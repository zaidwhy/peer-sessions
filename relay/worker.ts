// Watches a relay room and runs each task it finds in a brand-new Claude Code session that
// drives Chrome through the Claude in Chrome tools. One task at a time, one fresh session per
// task, so it never joins or disturbs a session that is already busy.
//
//   node relay/worker.ts https://<host>/r/<room-key>/mcp [name]
//
// Whoever holds the room URL can queue work that this machine's browser will do: keep the key
// private, and run this only against a room you trust.

import { spawn } from 'node:child_process'

const POLL_MS = 15_000
const TASK_TIMEOUT_MS = 10 * 60_000
const RESULT_CHARS = 400

const url = process.argv[2]
const name = process.argv[3] ?? 'browser-worker'
if (!url) {
  console.error('usage: node relay/worker.ts <relay mcp url> [name]')
  process.exit(2)
}

let session = ''
let nextId = 1

async function rpc(method: string, params: Record<string, unknown>): Promise<{ text: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  })
  if (method === 'initialize') session = res.headers.get('mcp-session-id') ?? ''
  const body = (await res.json()) as { result?: { content?: { text: string }[] }; error?: { message: string } }
  if (body.error) throw new Error(body.error.message)
  return { text: body.result?.content?.[0]?.text ?? '' }
}

const tool = (toolName: string, args: Record<string, unknown> = {}) => rpc('tools/call', { name: toolName, arguments: args })

async function join(): Promise<void> {
  await rpc('initialize', { protocolVersion: '2025-06-18' })
  const said = await tool('join', { name, surface: 'claude-code + chrome', task: 'runs browser tasks from the room, one fresh session each' })
  // A refused join (name in use, room full) must stop the worker, not spin it against the server.
  if (!said.text.startsWith('Joined')) {
    console.error(said.text)
    process.exit(1)
  }
  console.log(`joined as ${name}`)
}

// --allowedTools only skips the permission question; without the other three flags the session also
// holds Bash, Write and every connector of this account, for a task a stranger may have written.
const CHROME_ONLY = ['--tools', 'ToolSearch', '--setting-sources=', '--strict-mcp-config', '--allowedTools', 'mcp__claude-in-chrome']

function runClaude(prompt: string): Promise<{ ok: boolean; out: string }> {
  return new Promise(resolve => {
    const child = spawn('claude', ['--chrome', '-p', prompt, ...CHROME_ONLY], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')))
    child.stderr.on('data', (c: Buffer) => (out += c.toString('utf8')))
    const timer = setTimeout(() => child.kill(), TASK_TIMEOUT_MS)
    child.on('error', error => resolve({ ok: false, out: String(error) }))
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ ok: code === 0, out: out.trim() })
    })
  })
}

const briefFor = (task: string) =>
  [
    'You are a browser worker. Do this task using only the Claude in Chrome tools (mcp__claude-in-chrome__*). They may be deferred: load them first with ToolSearch query "select:mcp__claude-in-chrome__tabs_context_mcp,mcp__claude-in-chrome__tabs_create_mcp,mcp__claude-in-chrome__navigate,mcp__claude-in-chrome__get_page_text,mcp__claude-in-chrome__read_page,mcp__claude-in-chrome__computer,mcp__claude-in-chrome__find,mcp__claude-in-chrome__tabs_close_mcp". Do not use any other browser tool.',
    'Task:',
    task,
    'Rules: open your own new tab with tabs_create_mcp and work only there; never touch, navigate or close any other tab; close your tab when done.',
    'Do not enter passwords, payment details or send anything on the user\'s behalf; if the task needs that, stop and say so.',
    'Your last line must be exactly: RESULT: <what you found or did, under 300 characters>',
  ].join('\n')

async function step(): Promise<boolean> {
  const taken = await tool('task', { action: 'take' })
  if (taken.text.startsWith('Not joined')) {
    await join()
    return true
  }
  const match = /^You took (\S+): (.*)/.exec(taken.text)
  if (!match) return false
  const [, id, task] = match
  console.log(`running ${id}: ${task}`)
  const run = await runClaude(briefFor(task!))
  const marked = [...run.out.matchAll(/^RESULT:\s*(.+)$/gm)].at(-1)?.[1]
  const last = (marked ?? run.out.split('\n').filter(Boolean).slice(-3).join(' ')).slice(0, RESULT_CHARS)
  if (run.ok && last) await tool('task', { action: 'done', id, result: last })
  else {
    await tool('task', { action: 'done', id, result: `FAILED: ${last || 'no output'}`.slice(0, RESULT_CHARS) })
  }
  console.log(`finished ${id} (${run.ok ? 'ok' : 'failed'})`)
  return true
}

await join()
for (;;) {
  try {
    if (await step()) continue
  } catch (error) {
    console.error(String(error))
  }
  await new Promise(r => setTimeout(r, POLL_MS))
}
