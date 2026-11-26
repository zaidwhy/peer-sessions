import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { fileStore, memoryStore, relay, TOOLS, type Store } from './server.ts'

const KEY = 'k'.repeat(32)
const MIN = 60_000

async function boot(store: Store = memoryStore(), clock = { now: 1_000_000_000_000 }) {
  const server = relay(store, () => clock.now)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const rpc = async (path: string, body: unknown, session?: string) => {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify(body) })
    return { res, json: res.status === 200 ? await res.json() : null }
  }
  const connect = async () => {
    const init = await rpc(`/r/${KEY}/mcp`, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    const session = init.res.headers.get('mcp-session-id')!
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const out = await rpc(`/r/${KEY}/mcp`, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, session)
      return (out.json.result?.content?.[0]?.text ?? out.json.error?.message) as string
    }
    return { session, call, init: init.json }
  }
  return { server, base, rpc, connect, clock, close: () => new Promise<void>(r => { server.close(() => r()); server.closeAllConnections() }) }
}

test('initialize hands out a session and the room instructions; tools/list names every tool', async () => {
  const r = await boot()
  const a = await r.connect()
  assert.match(a.init.result.instructions, /call join first/)
  assert.equal(a.init.result.protocolVersion, '2025-06-18')
  const list = await r.rpc(`/r/${KEY}/mcp`, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, a.session)
  assert.deepEqual(list.json.result.tools.map((t: { name: string }) => t.name), TOOLS.map(t => t.name))
  await r.close()
})

test('a chat and a code session split work: add, take, a refused double take, done, and the author hears the result', async () => {
  const r = await boot()
  const chat = await r.connect()
  const code = await r.connect()
  assert.match(await chat.call('join', { name: 'planner', surface: 'claude.ai chat', task: 'plan the invoices v2 work' }), /Joined as planner/)
  assert.match(await chat.call('task', { action: 'add', goal: 'invoices v2', items: ['write the parser', 'write the renderer'] }), /Added 2 task\(s\) under "invoices v2"/)

  const joined = await code.call('join', { name: 'builder', surface: 'claude-code-web', task: 'build what the planner lists' })
  assert.match(joined, /planner \(\w+\) on claude\.ai chat/)
  assert.match(joined, /\[open\] write the parser/)
  assert.match(await code.call('task', { action: 'take' }), /You took t\w+: write the parser/)
  assert.match(await chat.call('task', { action: 'take', goal: 'invoices v2' }), /You took t\w+: write the renderer/)

  const parserId = /(t\w+) \[taken by/.exec(await chat.call('task', { action: 'list' }))![1]
  assert.match(await chat.call('task', { action: 'take', id: parserId }), /is taken by builder/)
  assert.match(await code.call('task', { action: 'done', id: parserId, result: 'parser in src/parse.py, tests green' }), /Recorded .* as done/)

  const heard = await chat.call('inbox')
  assert.match(heard, /builder .*\[task board\] \w+ done by builder: parser in src\/parse\.py, tests green/)
  assert.match(await chat.call('task', { action: 'list' }), /result \(builder.*parser in src\/parse\.py/s)
  await r.close()
})

test('messages reach the named session on its next call, and every reply carries them', async () => {
  const r = await boot()
  const a = await r.connect()
  const b = await r.connect()
  await a.call('join', { name: 'alpha', surface: 'terminal' })
  await b.call('join', { name: 'beta', surface: 'claude.ai chat' })
  assert.match(await a.call('message', { to: 'beta', text: 'pushing main in 5 min, pull first' }), /Sent to beta/)
  assert.match(await b.call('peers'), /Messages for you:\n- just now, alpha .*: pushing main in 5 min/)
  assert.equal(await b.call('inbox'), 'No new messages.')
  assert.match(await a.call('message', { to: 'nobody', text: 'hi' }), /no live session matches nobody/)
  await r.close()
})

test('a claim reports the holder, and a session gone past the live window stops holding it', async () => {
  const clock = { now: 1_000_000_000_000 }
  const r = await boot(memoryStore(), clock)
  const a = await r.connect()
  const b = await r.connect()
  await a.call('join', { name: 'alpha', surface: 'terminal' })
  await b.call('join', { name: 'beta', surface: 'claude.ai chat' })
  await a.call('claim', { resources: ['src/invoice.py'], note: 'parser rewrite' })
  assert.match(await b.call('claim', { resources: ['src/invoice.py'] }), /held by alpha .*\(parser rewrite\)/)
  clock.now += 30 * MIN
  assert.match(await b.call('peers'), /No other live sessions/)
  await r.close()
})

test('a take by a session that stopped answering is released; a finished task stays done', async () => {
  const clock = { now: 1_000_000_000_000 }
  const r = await boot(memoryStore(), clock)
  const a = await r.connect()
  const b = await r.connect()
  await a.call('join', { name: 'alpha', surface: 'terminal' })
  await a.call('task', { action: 'add', items: ['first', 'second'] })
  await a.call('task', { action: 'take' })
  await a.call('task', { action: 'take' })
  const id = /(t\w+) \[taken by you\] first/.exec(await a.call('task', { action: 'list' }))![1]
  await a.call('task', { action: 'done', id, result: 'did the first' })
  clock.now += 30 * MIN
  await b.call('join', { name: 'beta', surface: 'claude-code-web' })
  const board = await b.call('task', { action: 'list' })
  assert.match(board, /\[done\] first/)
  assert.match(board, /\[open\] second/)
  await r.close()
})

test('input is bounded: short keys 404, big bodies 413, no session and unknown tools are refused by name', async () => {
  const r = await boot()
  assert.equal((await r.rpc('/r/short/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).res.status, 404)
  const big = await fetch(`${r.base}/r/${KEY}/mcp`, { method: 'POST', body: 'x'.repeat(70 * 1024) }).catch(() => null)
  assert.ok(big === null || big.status === 413)
  const bare = await r.rpc(`/r/${KEY}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'peers' } })
  assert.match(bare.json.error.message, /No session/)
  const a = await r.connect()
  assert.match(await a.call('peers'), /Not joined yet/)
  assert.match(await a.call('nope'), /Unknown tool nope/)
  assert.equal((await fetch(`${r.base}/health`)).status, 200)
  assert.equal((await fetch(`${r.base}/r/${KEY}/mcp`)).status, 405)
  await r.close()
})

test('two rooms never see each other, and a room survives a server restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-'))
  try {
    const clock = { now: 1_000_000_000_000 }
    let r = await boot(fileStore(dir), clock)
    const a = await r.connect()
    await a.call('join', { name: 'alpha', surface: 'terminal' })
    await a.call('task', { action: 'add', items: ['survive a restart'] })
    await r.close()

    r = await boot(fileStore(dir), clock)
    const again = await r.connect()
    assert.match(await again.call('join', { name: 'beta', surface: 'claude.ai chat' }), /survive a restart/)
    const other = await r.rpc(`/r/${'z'.repeat(32)}/mcp`, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    const session = other.res.headers.get('mcp-session-id')!
    const out = await r.rpc(`/r/${'z'.repeat(32)}/mcp`, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'join', arguments: { name: 'gamma' } } }, session)
    assert.match(out.json.result.content[0].text, /The task board is empty/)
    await r.close()
  } finally {
    rmSync(dir, { recursive: true })
  }
})
