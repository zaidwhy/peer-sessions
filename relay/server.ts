// An MCP server (streamable HTTP, JSON replies) that puts claude.ai chats and Claude Code
// on the web in one room. Each room is a URL: /r/<key>/mcp. Whoever holds the URL is in the
// room, so the key is the credential: 24+ characters, never logged, rotate by changing it.
// Anyone who reaches the server can open a room of their own; RELAY_KEYS limits it to yours.

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'

import { NOT_JOINED, ROOM_TTL_MS, Room, emptyRoom, type RoomState } from './room.ts'
import { MAX_RESULT_CHARS, MAX_GOAL_CHARS, MAX_TASK_TEXT, MAX_TASKS_PER_ADD, MAX_NOTE_TEXT } from '../hooks/registry.ts'

const MAX_BODY = 64 * 1024
const MIN_KEY = 24
const ROOM_KEY = new RegExp(`^[A-Za-z0-9_-]{${MIN_KEY},}$`)
export const MAX_ROOMS = 200
// The ids this server hands out. Anything else used as one could name a property every object has.
const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']

export const INSTRUCTIONS = [
  'peer-sessions relay: this room lets several Claude sessions (claude.ai chats, Claude Code in the browser or a terminal) work on one job without colliding.',
  'You cannot be interrupted here, only answered: call join first (name, surface, one line on what you are doing), then call inbox between steps; every reply also carries any new messages.',
  'To split work: one session adds tasks (task add), the others take them (task take), claim what they touch (claim), and report what they did (task done, with a result). A session that stops without finishing releases its tasks.',
  'Before editing something shared, claim it; if claim reports a holder, message them instead of overwriting.',
].join(' ')

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required })
const str = (maxLength: number) => ({ type: 'string', maxLength })

export const TOOLS = [
  { name: 'join', description: 'Enter the room. name: how peers see you; surface: where you run (claude.ai chat, claude-code-web, terminal); task: one line on what you are doing. Returns who else is here, the task board and pinned notes. Call first.', inputSchema: obj({ name: str(40), surface: str(30), task: str(160) }) },
  { name: 'peers', description: 'Who else is in the room, what they are doing and what they claim.', inputSchema: obj({}) },
  { name: 'message', description: 'Send a short message to one session (to: its name or id) or to "all". It is read the next time that session calls this server.', inputSchema: obj({ to: str(80), text: str(600) }, ['to', 'text']) },
  { name: 'inbox', description: 'Messages sent to you since you last looked. Call between steps of long work.', inputSchema: obj({}) },
  { name: 'claim', description: 'Say what you are working on (files, folders, branch:<name>, port:<n>) so peers do not overwrite it; reports who already holds it. release: true gives claims back.', inputSchema: obj({ resources: { type: 'array', items: str(300), maxItems: 20 }, note: str(200), release: { type: 'boolean' } }, ['resources']) },
  { name: 'task', description: 'The shared task board. add: items (up to 10) and an optional goal. list. take: id, or none for the next open task. done: id and result (what you did and where). drop: give a task back.', inputSchema: obj({ action: { type: 'string', enum: ['add', 'list', 'take', 'done', 'drop'] }, goal: str(MAX_GOAL_CHARS), items: { type: 'array', items: str(MAX_TASK_TEXT), maxItems: MAX_TASKS_PER_ADD }, id: str(40), result: str(MAX_RESULT_CHARS) }, ['action']) },
  { name: 'pin', description: 'Pin a note every session sees when it joins (for up to 168 hours). unpin: a note id.', inputSchema: obj({ text: str(MAX_NOTE_TEXT), hours: { type: 'number', minimum: 1, maximum: 168 }, unpin: str(80) }) },
  { name: 'leave', description: 'Leave the room; what you took and did not finish is open again.', inputSchema: obj({}) },
]

// sweep forgets every room unused since `before` and returns the ids of the rest.
export type Store = { load(roomId: string): RoomState | null; save(roomId: string, state: RoomState): void; sweep(before: number): Set<string> }

export const memoryStore = (): Store => {
  const rooms = new Map<string, string>()
  const usedAt = (json: string) => Math.max(0, ...Object.values((JSON.parse(json) as RoomState).seats).map(s => s.seenAt))
  return {
    load: id => (rooms.has(id) ? (JSON.parse(rooms.get(id)!) as RoomState) : null),
    save: (id, state) => void rooms.set(id, JSON.stringify(state)),
    sweep: before => {
      for (const [id, json] of rooms) if (usedAt(json) < before) rooms.delete(id)
      return new Set(rooms.keys())
    },
  }
}

// Written through a temp file so a crash mid-write never leaves half a room behind.
export const fileStore = (dir: string): Store => {
  mkdirSync(dir, { recursive: true })
  return {
    load: id => {
      try {
        return JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8')) as RoomState
      } catch {
        return null
      }
    },
    save: (id, state) => {
      const tmp = join(dir, `${id}.json.tmp`)
      writeFileSync(tmp, JSON.stringify(state))
      renameSync(tmp, join(dir, `${id}.json`))
    },
    sweep: before => {
      const kept = new Set<string>()
      for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
        if (statSync(join(dir, file)).mtimeMs < before) rmSync(join(dir, file))
        else kept.add(file.slice(0, -'.json'.length))
      }
      return kept
    },
  }
}

const roomIdOf = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 16)

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

export function relay(store: Store, clock: () => number = Date.now, allowedKeys: readonly string[] = []) {
  const rooms = new Map<string, Room>()
  const allowedRooms = new Set(allowedKeys.map(roomIdOf))

  // Only a join opens a room, so asking about made-up keys fills nothing.
  const roomFor = (key: string, isJoin: boolean): Room | 'unknown' | 'no space' => {
    const id = roomIdOf(key)
    const cached = rooms.get(id)
    if (cached) return cached
    const stored = store.load(id)
    if (!stored && !isJoin) return 'unknown'
    if (!stored) {
      const kept = store.sweep(clock() - ROOM_TTL_MS)
      for (const open of rooms.keys()) if (!kept.has(open)) rooms.delete(open)
      if (kept.size >= MAX_ROOMS) return 'no space'
    }
    const room = new Room(stored ?? emptyRoom())
    rooms.set(id, room)
    return room
  }

  const answer = (rpc: Rpc, key: string, sessionHeader: string | undefined): { status: number; body?: unknown; session?: string } => {
    const reply = (result: unknown) => ({ status: 200, body: { jsonrpc: '2.0', id: rpc.id ?? null, result } })
    const fail = (code: number, message: string) => ({ status: 200, body: { jsonrpc: '2.0', id: rpc.id ?? null, error: { code, message } } })
    if (rpc.id === undefined) return { status: 202 }
    switch (rpc.method) {
      case 'initialize': {
        const asked = typeof rpc.params?.protocolVersion === 'string' ? rpc.params.protocolVersion : ''
        const out = reply({
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'peer-sessions-relay', version: '0.1.0' },
          instructions: INSTRUCTIONS,
        })
        return { ...out, session: randomUUID() }
      }
      case 'ping':
        return reply({})
      case 'tools/list':
        return reply({ tools: TOOLS })
      case 'tools/call': {
        const name = typeof rpc.params?.name === 'string' ? rpc.params.name : ''
        const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>
        if (!TOOLS.some(t => t.name === name)) return fail(-32602, `Unknown tool ${name}.`)
        const sessionId = sessionHeader || (typeof args.session === 'string' ? args.session : '')
        if (!SESSION_ID.test(sessionId)) return fail(-32602, 'No session: send the Mcp-Session-Id header from initialize.')
        const room = roomFor(key, name === 'join')
        if (room === 'no space') return fail(-32000, 'This server holds too many rooms.')
        // The same reply a known room gives, so a session whose room was lost knows to join again.
        if (room === 'unknown') return reply({ content: [{ type: 'text', text: NOT_JOINED }] })
        const text = room.call(sessionId, name, args, clock())
        store.save(roomIdOf(key), room.state)
        return reply({ content: [{ type: 'text', text }] })
      }
      default:
        return fail(-32601, `Method not found: ${rpc.method ?? ''}`)
    }
  }

  const read = (req: IncomingMessage): Promise<string | null> =>
    new Promise(resolve => {
      let size = 0
      let isTooBig = false
      const chunks: Buffer[] = []
      // Keep draining after the cap so the 413 can reach the client; the bytes are dropped, not stored.
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > MAX_BODY) isTooBig = true
        else chunks.push(c)
      })
      req.on('end', () => resolve(isTooBig ? null : Buffer.concat(chunks).toString('utf8')))
      req.on('error', () => resolve(null))
    })

  const send = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, body === undefined ? headers : { 'content-type': 'application/json', ...headers })
    res.end(body === undefined ? undefined : JSON.stringify(body))
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0]!
    const match = /^\/r\/([A-Za-z0-9_-]+)\/mcp$/.exec(path)
    // One line per request, and only addresses this server knows are named: a mistyped one can hold the key.
    const shown = match ? '/r/<key>/mcp' : path === '/health' ? path : '<unknown path>'
    res.on('finish', () => console.log(`${new Date().toISOString()} ${req.method} ${shown} ${res.statusCode} ua=${String(req.headers['user-agent'] ?? '').slice(0, 40)}`))
    if (path === '/health') return send(res, 200, { ok: true, rooms: rooms.size })
    if (!match || match[1]!.length < MIN_KEY) return send(res, 404, { error: 'not found' })
    if (allowedRooms.size && !allowedRooms.has(roomIdOf(match[1]!))) return send(res, 404, { error: 'not found' })
    if (req.method === 'DELETE') return send(res, 200, {})
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST, DELETE' })
    const raw = await read(req)
    if (raw === null) return send(res, 413, { error: `body over ${MAX_BODY} bytes` })
    let rpc: Rpc
    try {
      rpc = JSON.parse(raw) as Rpc
    } catch {
      return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
    }
    if (Array.isArray(rpc)) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batches are not supported' } })
    if (typeof rpc !== 'object' || rpc === null) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'the body must be a JSON-RPC object' } })
    const header = req.headers['mcp-session-id']
    const out = answer(rpc, match[1]!, typeof header === 'string' ? header.slice(0, 80) : undefined)
    send(res, out.status, out.body, out.session ? { 'mcp-session-id': out.session } : {})
  }

  // One bad request must not take every room down with it.
  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(`${new Date().toISOString()} request failed: ${error instanceof Error ? error.stack : String(error)}`)
      if (!res.headersSent) send(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'internal error' } })
      else res.destroy()
    })
  })
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 8787)
  const dir = process.env.RELAY_DATA ?? join(process.cwd(), 'relay-data')
  // Loopback unless asked: the room key is the only credential, and the HTTPS proxy runs beside this.
  const host = process.env.HOST ?? '127.0.0.1'
  const keys = (process.env.RELAY_KEYS ?? '').split(',').map(k => k.trim()).filter(Boolean)
  if (keys.some(k => !ROOM_KEY.test(k))) {
    console.error(`RELAY_KEYS: every key needs ${MIN_KEY} or more letters, digits, - or _`)
    process.exit(2)
  }
  relay(fileStore(dir), Date.now, keys).listen(port, host, () => console.log(`peer-sessions relay on ${host}:${port}, rooms in ${dir}, ${keys.length ? `${keys.length} allowed key(s)` : 'any key opens a room (RELAY_KEYS limits it)'}`))
}
