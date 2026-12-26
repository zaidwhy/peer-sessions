// One room: the sessions that joined through one shared URL, their messages, claims
// and task board. Pure state and decisions; the HTTP layer and the disk live elsewhere.
// Task, claim and note rules are the plugin's own (hooks/registry.ts), so a task means
// the same thing on a terminal and in a browser.

import {
  addClaims,
  addNote,
  addTasks,
  boardBlock,
  boardOf,
  doneIdsOf,
  dropTake,
  finishTask,
  findEntry,
  newRecord,
  nextOpen,
  notesBlock,
  notesFor,
  normResource,
  overlappingClaims,
  releaseClaims,
  removeNotes,
  takeTask,
  agoText,
  durationText,
  oneLine,
  MAX_CLAIMS,
  MAX_GOAL_CHARS,
  MAX_NOTE_HOURS,
  MAX_NOTE_TEXT,
  MAX_RESULT_CHARS,
  MAX_TASK_TEXT,
  MAX_TASKS,
  MAX_TASKS_PER_ADD,
  type SessionRecord,
} from '../hooks/registry.ts'

export const SCOPE = 'room'
// A browser chat only touches the relay when its model calls a tool, which can be
// hours apart, so "live" here is far looser than the terminal plugin's three minutes.
export const LIVE_MS = 20 * 60_000
export const MAIL_TTL_MS = 24 * 60 * 60_000
// Tasks and notes last at most this long, so a room unused for it holds nothing.
export const ROOM_TTL_MS = 7 * 24 * 60 * 60_000
export const MAX_SEATS = 50
// Quiet and departed sessions keep their tasks on the board, so more are stored than may be live.
export const MAX_STORED_SEATS = 200
export const MAX_MAIL = 200
export const MAX_NAME = 40
export const MAX_TEXT = 600
export const MAX_SURFACE = 30

export type Seat = { rec: SessionRecord; name: string; surface: string; seenAt: number }
export type Mail = { id: number; from: string; to: string; text: string; at: number }
export type RoomState = { seats: Record<string, Seat>; mail: Mail[]; cursor: Record<string, number>; counter: number }

export const emptyRoom = (): RoomState => ({ seats: {}, mail: [], cursor: {}, counter: 0 })

export const NOT_JOINED = 'Not joined yet: call join first (name, what you are doing).'

type Args = Record<string, unknown>
const FULL = `Room is full (${MAX_SEATS} live sessions). Ask a member to leave.`
const text = (v: unknown, max: number) => (typeof v === 'string' ? oneLine(v).slice(0, max) : '')
const short = (id: string) => id.slice(0, 8)

const hasWork = (seat: Seat) => (seat.rec.tasks ?? []).length + (seat.rec.finished ?? []).length + (seat.rec.notes ?? []).length > 0

const isLive = (seat: Seat, now: number) => now - seat.seenAt <= LIVE_MS && !seat.rec.ended

export class Room {
  state: RoomState

  constructor(state: RoomState) {
    this.state = state
  }

  private nameOf = (record: { id: string }): string => this.state.seats[record.id]?.name ?? record.id.slice(0, 8)

  private live(now: number, except?: string): Seat[] {
    return Object.values(this.state.seats).filter(s => s.rec.id !== except && isLive(s, now))
  }

  private label(seat: Seat | undefined, id: string): string {
    return seat ? `${seat.name} (${short(id)})` : short(id)
  }

  private resolve(target: string, now: number): { seat: Seat } | { error: string } {
    const wanted = target.trim().toLowerCase()
    if (wanted.length < 3) return { error: 'to must be a session id prefix or a name (3+ characters) from peers, or "all".' }
    const hits = this.live(now).filter(s => s.rec.id.startsWith(wanted) || s.name.toLowerCase() === wanted)
    if (hits.length === 1) return { seat: hits[0]! }
    return { error: hits.length ? `${target} matches ${hits.length} sessions; use the id.` : `no live session matches ${target}.` }
  }

  // Everything a session has not been told yet: messages for it, appended to every reply
  // because a browser session cannot be interrupted, only answered.
  private unread(id: string, now: number): string {
    const cursor = this.state.cursor[id] ?? 0
    const mine = this.state.mail.filter(m => m.id > cursor && m.from !== id && m.at >= now - MAIL_TTL_MS && (m.to === 'all' || m.to === id))
    const newest = this.state.mail.at(-1)?.id ?? cursor
    this.state.cursor[id] = newest
    if (!mine.length) return ''
    const lines = mine.map(m => `- ${agoText(m.at, now)}, ${this.label(this.state.seats[m.from], m.from)}${m.to === 'all' ? ' (to all)' : ''}: ${m.text}`)
    return ['[peer-sessions] Messages for you:', ...lines].join('\n')
  }

  private boardNow(now: number) {
    const live = new Set(this.live(now).map(s => s.rec.id))
    return boardOf(Object.values(this.state.seats).map(s => s.rec), SCOPE, live, now)
  }

  private openCount(now: number): number {
    return this.boardNow(now).filter(e => e.state === 'open').length
  }

  call(id: string, tool: string, args: Args, now: number): string {
    this.prune(now)
    const seat = this.state.seats[id]
    if (tool !== 'join' && (!seat || seat.rec.ended)) return NOT_JOINED
    if (seat && tool !== 'join' && tool !== 'leave' && !isLive(seat, now) && this.live(now).length >= MAX_SEATS) return FULL
    if (seat && tool !== 'join') seat.seenAt = now
    const reply = this.dispatch(id, tool, args, now)
    const mail = tool === 'inbox' ? '' : this.unread(id, now)
    const open = tool === 'task' ? 0 : this.openCount(now)
    const hint = open && tool !== 'join' ? `[peer-sessions] ${open} open task(s) on the board: task action "list".` : ''
    return [reply, mail, hint].filter(Boolean).join('\n\n')
  }

  private prune(now: number) {
    // Seats gone for a day carry nothing worth keeping; their tasks age out with the 7-day TTL.
    for (const [id, seat] of Object.entries(this.state.seats)) {
      if (now - seat.seenAt > (hasWork(seat) ? ROOM_TTL_MS : MAIL_TTL_MS)) delete this.state.seats[id]
    }
    this.state.mail = this.state.mail.filter(m => m.at >= now - MAIL_TTL_MS).slice(-MAX_MAIL)
    // What a session has read is remembered while any of it is kept, so rejoining does not repeat it.
    const oldest = this.state.mail[0]?.id ?? Infinity
    for (const [id, read] of Object.entries(this.state.cursor)) if (!this.state.seats[id] && read < oldest) delete this.state.cursor[id]
  }

  private dispatch(id: string, tool: string, args: Args, now: number): string {
    switch (tool) {
      case 'join':
        return this.join(id, args, now)
      case 'leave':
        return this.leave(id)
      case 'peers':
        return this.peers(id, now)
      case 'message':
        return this.message(id, args, now)
      case 'inbox':
        return this.unread(id, now) || 'No new messages.'
      case 'claim':
        return this.claim(id, args, now)
      case 'task':
        return this.task(id, args, now)
      case 'pin':
        return this.pin(id, args, now)
      default:
        return `Unknown tool ${tool}.`
    }
  }

  // The quietest session with no task or note of its own on the board gives up its place first.
  private hasStoredSeat(now: number): boolean {
    const seats = Object.entries(this.state.seats)
    if (seats.length < MAX_STORED_SEATS) return true
    const isSpare = (s: Seat) => !isLive(s, now) && !(s.rec.tasks ?? []).some(t => t.until >= now) && !(s.rec.notes ?? []).some(n => n.until >= now)
    const spare = seats.filter(([, s]) => isSpare(s)).sort((a, b) => a[1].seenAt - b[1].seenAt)[0]
    if (!spare) return false
    this.handOverFinishes(spare[1])
    delete this.state.seats[spare[0]]
    return true
  }

  // A task reads as done because of a finish in some seat, so the finish moves to the task's author.
  private handOverFinishes(from: Seat) {
    for (const done of from.rec.finished ?? []) {
      const author = Object.values(this.state.seats).find(s => (s.rec.tasks ?? []).some(t => t.id === done.task))
      if (!author) continue
      const moved = { ...done, result: `${from.name}: ${done.result}`.slice(0, MAX_RESULT_CHARS) }
      author.rec = { ...author.rec, finished: [...(author.rec.finished ?? []), moved].sort((a, b) => a.at - b.at) }
    }
  }

  private join(id: string, args: Args, now: number): string {
    const known = this.state.seats[id]
    if (!(known && isLive(known, now)) && this.live(now).length >= MAX_SEATS) return FULL
    if (!known && !this.hasStoredSeat(now)) return `This room remembers ${MAX_STORED_SEATS} sessions with open tasks or notes, its limit. Use a new room key.`
    const surface = text(args.surface, MAX_SURFACE) || 'unknown'
    const name = text(args.name, MAX_NAME) || `${surface}-${short(id).slice(0, 4)}`
    const clash = Object.values(this.state.seats).find(s => s.rec.id !== id && isLive(s, now) && s.name.toLowerCase() === name.toLowerCase())
    if (clash) return `The name ${name} is in use by a live session. Join again with another name.`
    const rec: SessionRecord = { ...(known?.rec ?? newRecord(id, SCOPE, now)), repo: SCOPE, common: SCOPE, intent: text(args.task, 160), ended: false }
    this.state.seats[id] = { rec, name, surface, seenAt: now }
    const peers = this.peers(id, now)
    const board = this.boardNow(now)
    const pinned = notesFor(Object.values(this.state.seats).map(s => s.rec), SCOPE, now)
    return [
      `Joined as ${name}, id ${short(id)}. Your id is this connection's identity: if a call says you are not joined, join again with the same name.`,
      peers,
      board.length ? boardBlock('Shared task board:', board.filter(e => e.state !== 'done' || now - (e.finishedAt ?? 0) < 24 * 3_600_000), id, now, this.nameOf) : 'The task board is empty.',
      pinned.length ? notesBlock(pinned, now) : '',
      this.unread(id, now),
    ].filter(Boolean).join('\n\n')
  }

  private leave(id: string): string {
    const seat = this.state.seats[id]
    if (seat && hasWork(seat)) seat.rec = { ...seat.rec, ended: true, claims: [] }
    else delete this.state.seats[id]
    return 'Left the room. Anything you took and did not finish is open again.'
  }

  private peers(id: string, now: number): string {
    const others = this.live(now, id)
    if (!others.length) return 'No other live sessions in this room.'
    const lines = others.flatMap(s => {
      const claims = (s.rec.claims ?? []).map(c => `${c.resource}${c.note ? ` (${c.note})` : ''}`)
      return [
        `- ${s.name} (${short(s.rec.id)}) on ${s.surface}, last heard ${agoText(s.seenAt, now)}`,
        `  doing: ${s.rec.intent || 'no task given'}`,
        ...(claims.length ? [`  claims: ${claims.join(', ')}`] : []),
      ]
    })
    return [`${others.length} other live session(s) (a browser session is "live" for ${durationText(LIVE_MS)} after its last call):`, ...lines].join('\n')
  }

  private message(id: string, args: Args, now: number): string {
    const body = text(args.text, MAX_TEXT)
    if (!body) return 'Nothing sent: text is empty.'
    const to = text(args.to, 80).toLowerCase()
    let target = 'all'
    if (to !== 'all') {
      const found = this.resolve(to, now)
      if ('error' in found) return `Nothing sent: ${found.error}`
      target = found.seat.rec.id
    }
    this.state.counter += 1
    this.state.mail.push({ id: this.state.counter, from: id, to: target, text: body, at: now })
    const reach = target === 'all' ? `all ${this.live(now, id).length} live session(s)` : this.label(this.state.seats[target], target)
    return `Sent to ${reach}. They read it the next time their model calls this server; it is kept 24 h.`
  }

  private claim(id: string, args: Args, now: number): string {
    const seat = this.state.seats[id]!
    const resources = (Array.isArray(args.resources) ? args.resources : []).filter((r): r is string => typeof r === 'string').map(r => normResource(r, SCOPE)).filter(Boolean)
    if (args.release === true) {
      seat.rec = releaseClaims(seat.rec, resources)
      return resources.length ? `Released ${resources.join(', ')}.` : 'Released every claim of this session.'
    }
    if (!resources.length) return 'Nothing claimed: resources is empty.'
    const others = this.live(now, id).map(s => s.rec)
    const clashes = overlappingClaims(others, resources)
    seat.rec = addClaims(seat.rec, resources.slice(0, MAX_CLAIMS), text(args.note, 200), now)
    const held = clashes.map(c => `${c.claim.resource} is held by ${this.label(this.state.seats[c.peer.id], c.peer.id)}${c.claim.note ? ` (${c.claim.note})` : ''}`)
    return held.length ? `Claimed ${resources.join(', ')}, but: ${held.join('; ')}. Message them before touching it.` : `Claimed ${resources.join(', ')}.`
  }

  private pin(id: string, args: Args, now: number): string {
    const seat = this.state.seats[id]!
    const unpin = text(args.unpin, 80)
    if (unpin) {
      seat.rec = removeNotes(seat.rec, unpin)
      return `Unpinned ${unpin}.`
    }
    const body = text(args.text, MAX_NOTE_TEXT)
    if (!body) return 'Nothing pinned: text is empty.'
    const hours = Math.min(MAX_NOTE_HOURS, Math.max(1, typeof args.hours === 'number' ? args.hours : 24))
    this.state.counter += 1
    const note = { id: `n${this.state.counter}`, text: body, at: now, until: now + hours * 3_600_000, scope: SCOPE }
    seat.rec = addNote(seat.rec, note)
    return `Pinned ${note.id} for ${hours} h. Everyone who joins this room sees it.`
  }

  private task(id: string, args: Args, now: number): string {
    const seat = this.state.seats[id]!
    const action = text(args.action, 12).toLowerCase() || 'list'
    const typed = text(args.id, 40)
    if (action === 'add') {
      const raw: unknown[] = Array.isArray(args.items) ? args.items : typeof args.text === 'string' ? [args.text] : []
      const items = raw.map(x => text(x, MAX_TASK_TEXT)).filter(Boolean).slice(0, MAX_TASKS_PER_ADD)
      if (!items.length) return `Nothing added: items needs at least one task of up to ${MAX_TASK_TEXT} characters.`
      const goal = text(args.goal, MAX_GOAL_CHARS)
      const withTasks = addTasks(seat.rec, goal, items, SCOPE, now, () => {
        this.state.counter += 1
        return `t${id.slice(0, 3)}${this.state.counter}`
      }, doneIdsOf(this.boardNow(now)))
      if (!withTasks) return `Nothing added: you would have more than ${MAX_TASKS} unfinished tasks. Finish some first (action "done").`
      seat.rec = withTasks
      const added = (seat.rec.tasks ?? []).slice(-items.length)
      return `Added ${added.length} task(s)${goal ? ` under "${goal}"` : ''}: ${added.map(t => t.id).join(', ')}.`
    }
    const board = this.boardNow(now)
    const lines = (list: typeof board) => (list.length ? list.map(e => `- ${e.task.id} [${e.state}] ${e.task.text}`).join('\n') : 'none')
    if (action === 'list') return board.length ? boardBlock('Task board:', board, id, now, this.nameOf) : 'The task board is empty. Add tasks with action "add".'
    if (action === 'take') {
      const found = typed ? findEntry(board, typed) : nextOpen(board, text(args.goal, MAX_GOAL_CHARS) || undefined)
      if (found === 'ambiguous') return `Nothing taken: ${typed} matches more than one task; use more of the id.`
      if (!found) return typed ? `Nothing taken: no task starts with ${typed}.\n${lines(board)}` : 'Nothing open to take.'
      if (found.state === 'done') return `${found.task.id} is already done: ${found.result ?? ''}`
      if (found.state === 'taken' && found.holder?.id !== id) return `${found.task.id} is taken by ${this.label(this.state.seats[found.holder!.id], found.holder!.id)}. Pick another.\n${lines(board.filter(e => e.state === 'open'))}`
      // One server, one thread, one writer: unlike the terminal plugin there is no race to lose.
      seat.rec = takeTask(seat.rec, found.task.id, now)
      return `You took ${found.task.id}: ${found.task.text}\nClaim what it touches with the claim tool, then finish with action "done" and a short result.`
    }
    if (action === 'done' || action === 'drop') {
      const found = typed ? findEntry(board, typed) : null
      if (found === 'ambiguous') return `Nothing changed: ${typed} matches more than one task; use more of the id.`
      if (!found) return typed ? `Nothing changed: no task starts with ${typed}.` : 'Nothing changed: id is required.'
      if (action === 'drop') {
        if (found.holder?.id !== id || found.state !== 'taken') return `${found.task.id} is not taken by you.`
        seat.rec = dropTake(seat.rec, found.task.id)
        return `Gave back ${found.task.id}; it is open again.`
      }
      const result = text(args.result, MAX_RESULT_CHARS)
      if (!result) return 'Nothing recorded: result is empty. Say what you did and where.'
      if (found.state === 'taken' && found.holder?.id !== id) return `${found.task.id} is held by ${this.label(this.state.seats[found.holder!.id], found.holder!.id)}; only the holder finishes it.`
      seat.rec = finishTask(seat.rec, found.task.id, result, now)
      if (found.author.id !== id) {
        this.state.counter += 1
        this.state.mail.push({ id: this.state.counter, from: id, to: found.author.id, text: `[task board] ${found.task.id} done by ${seat.name}: ${result}`, at: now })
      }
      const open = board.filter(e => e.state === 'open' && e.task.id !== found.task.id).length
      return `Recorded ${found.task.id} as done. ${open} task(s) still open${open ? ': take the next with action "take".' : '.'}`
    }
    return 'Unknown action. Use list, add, take, done or drop.'
  }
}
