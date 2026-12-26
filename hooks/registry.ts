// The registry's data and the decisions made on it, with no engine calls, so
// tests reach every rule directly.

export const SHAPE = 1
export const HEARTBEAT_MS = 60_000
// Three missed heartbeats: a session that crashed drops out within minutes.
export const LIVE_MS = 3 * HEARTBEAT_MS + 15_000
export const EDIT_CONFLICT_MS = 30 * 60_000
export const MAX_TOUCHED = 200
export const MAX_INTENT_CHARS = 160
// "continue", "yes", "okay do it" say nothing a peer can act on.
export const MIN_INTENT_CHARS = 20
export const MAX_RECORD_BYTES = 64 * 1024
export const MAX_PEERS_READ = 50
export const MAX_CLAIMS = 20
export const MAX_RESOURCE_CHARS = 300
export const MAX_NOTE_CHARS = 200
const MAX_SHELL_TARGETS = 10

// A claim is a session saying "this is mine for now": a file, a folder, or a
// named resource such as port:3000 or db:local. It lasts while the session is live.
export type Claim = { resource: string; note: string; at: number }

// A message lives in its sender's own file (no session writes another's) until
// it expires; each receiver remembers which ids it has already been shown.
export type Message = { id: string; to: string; text: string; at: number }
export const MESSAGE_TTL_MS = 30 * 60_000
export const MAX_OUTBOX = 20
export const MAX_SEEN = 200
export const MAX_MESSAGE_CHARS = 600

// An ended session's record stays on disk; read back, it is the repository's trail.
export const TRAIL_MS = 7 * 24 * 60 * 60_000
// "Last written by" is only worth saying while it is recent enough to matter.
export const BLAME_MS = 24 * 60 * 60_000
export const MAX_TRAIL_SHOWN = 3
export const MAX_NOTES = 10
export const MAX_NOTE_TEXT = 400
export const MAX_NOTE_HOURS = 7 * 24

// A pinned note: everyone working in `scope` (a repository, or a folder outside
// git) sees it until `until`, whether or not its author is still live.
export type Note = { id: string; text: string; at: number; until: number; scope: string }

// A unit of shared work. It lives in its author's file; whoever takes it records that in their own.
export type Task = { id: string; goal: string; text: string; at: number; until: number; scope: string }
export type TaskTake = { task: string; at: number }
export type TaskDone = { task: string; at: number; result: string }
export const TASK_TTL_MS = 7 * 24 * 60 * 60_000
export const MAX_TASKS = 30
// A finish that is forgotten reopens its task, so every finish is kept as long as a task can last;
// only the newest MAX_TASKS keep their whole result, and the oldest keep none.
const SHORT_RESULTS = 100
const OLD_RESULT_CHARS = 60
export const MAX_TASK_TEXT = 300
export const MAX_GOAL_CHARS = 80
export const MAX_RESULT_CHARS = 400
export const MAX_TASKS_PER_ADD = 10

export type SessionRecord = {
  shape: number
  id: string
  cwd: string
  repo: string | null
  branch: string | null
  started: number
  intent: string
  touched: Record<string, number>
  // Optional so a 0.1.0 session's record still reads as a peer.
  claims?: Claim[]
  // The repository's shared git dir: one value for every worktree of a repo.
  common?: string | null
  outbox?: Message[]
  seen?: string[]
  // The person chose not to share the task line (userConfig shareTask: false).
  isTaskHidden?: boolean
  // Notes pinned for a repository; they live in this file, so they outlast the session.
  notes?: Note[]
  // The shared task board: tasks this session created, tasks it took, tasks it finished.
  // Each session writes only its own file, so a task's owner is computed by reading all of them.
  tasks?: Task[]
  takes?: TaskTake[]
  finished?: TaskDone[]
  ended?: boolean
}

export const newRecord = (id: string, cwd: string, now: number): SessionRecord => ({
  shape: SHAPE,
  id,
  cwd: normPath(cwd, cwd),
  repo: null,
  branch: null,
  started: now,
  intent: '',
  touched: {},
})

// What a session writes is printed inside lines of this plugin's own; a line break in it
// would let it write such a line itself.
export const oneLine = (text: string): string => text.replace(/[\s\p{Cc}]+/gu, ' ').trim()

const isWindowsPath = (path: string) => /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\')

// One spelling per file: forward slashes, and on Windows one case, since
// C:\Repo\App.py and c:/repo/app.py are the same file there.
export const normPath = (path: string, cwd: string): string => {
  let full = path.replace(/\\/g, '/')
  const isAbsolute = full.startsWith('/') || /^[a-zA-Z]:\//.test(full)
  if (!isAbsolute) full = `${cwd.replace(/\\/g, '/').replace(/\/$/, '')}/${full}`
  const parts: string[] = []
  for (const part of full.split('/')) {
    if (part === '..') parts.pop()
    else if (part !== '.' && !(part === '' && parts.length > 0)) parts.push(part)
  }
  const joined = parts.join('/')
  return isWindowsPath(path) || isWindowsPath(cwd) ? joined.toLowerCase() : joined
}

const bytesIn = (text: string) => new TextEncoder().encode(text).length

// The file a session writes. Readers skip one over MAX_RECORD_BYTES, and a session nobody can
// read looks gone, so the oldest of what it only keeps for hints is left out first.
export const recordText = (record: SessionRecord): string => {
  let kept = record
  let text = JSON.stringify(kept)
  while (bytesIn(text) > MAX_RECORD_BYTES) {
    const files = Object.entries(kept.touched).sort((a, b) => b[1] - a[1])
    if (files.length > 0) kept = { ...kept, touched: Object.fromEntries(files.slice(0, Math.floor(files.length / 2))) }
    else if (kept.seen?.length) kept = { ...kept, seen: [] }
    else if (kept.finished?.some(d => d.result)) kept = { ...kept, finished: kept.finished.map(d => ({ ...d, result: '' })) }
    else if (kept.claims?.some(c => c.note)) kept = { ...kept, claims: kept.claims.map(c => ({ ...c, note: '' })) }
    else if (kept.outbox?.length) kept = { ...kept, outbox: kept.outbox.slice(1) }
    else if (kept.finished?.length) kept = { ...kept, finished: kept.finished.slice(Math.ceil(kept.finished.length / 2)) }
    else if (kept.notes?.length) kept = { ...kept, notes: kept.notes.slice(0, -1) }
    else break
    text = JSON.stringify(kept)
  }
  return text
}

export const parseRecord = (text: string): SessionRecord | null => {
  try {
    const value = JSON.parse(text)
    if (value?.shape !== SHAPE || typeof value.id !== 'string' || typeof value.touched !== 'object') return null
    return value as SessionRecord
  } catch {
    return null
  }
}

export const intentFrom = (prompt: string): string | null => {
  const firstLine = prompt.trim().split(/\r?\n/)[0] ?? ''
  const words = firstLine.replace(/\s+/g, ' ').trim()
  if (words.length < MIN_INTENT_CHARS || words.startsWith('/') || words.startsWith('<')) return null
  return words.length > MAX_INTENT_CHARS ? `${words.slice(0, MAX_INTENT_CHARS - 3)}...` : words
}

export const touch = (record: SessionRecord, path: string, now: number): SessionRecord => {
  const touched = { ...record.touched, [path]: now }
  const entries = Object.entries(touched)
  if (entries.length <= MAX_TOUCHED) return { ...record, touched }
  entries.sort((a, b) => b[1] - a[1])
  return { ...record, touched: Object.fromEntries(entries.slice(0, MAX_TOUCHED)) }
}

export type EditConflict = { peer: SessionRecord; touchedAt: number }

export const editConflict = (peers: readonly SessionRecord[], path: string, now: number): EditConflict | null => {
  for (const peer of peers) {
    const touchedAt = peer.touched[path]
    if (touchedAt !== undefined && now - touchedAt <= EDIT_CONFLICT_MS) return { peer, touchedAt }
  }
  return null
}

// Commands that change what another session in the same checkout sees, or
// race it to the remote. Reads (status, log, diff, fetch) stay free.
const RACING_GIT = /\bgit\b(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+(commit|push|pull|rebase|merge|reset|checkout|switch|stash|cherry-pick|revert|am)\b/

export const racingGitVerb = (command: string): string | null => RACING_GIT.exec(command)?.[1] ?? null

export const sameCheckout = (peers: readonly SessionRecord[], repo: string | null): SessionRecord[] =>
  repo === null ? [] : peers.filter(peer => peer.repo === repo)

const unquote = (token: string) => token.replace(/^(["'])(.*)\1$/, '$2')

const QUOTED_OR_BARE = String.raw`("[^"]+"|'[^']+'|[^\s;&|<>()]+)`

// The folder a shell command really works in: a leading `cd X &&` / `cd X;`
// (also `Set-Location X;`), else the session's own folder.
export const commandDir = (command: string, cwd: string): string => {
  const cd = new RegExp(String.raw`^\s*(?:cd|Set-Location|pushd)\s+${QUOTED_OR_BARE}\s*(?:&&|;)`, 'i').exec(command)
  return cd?.[1] ? normPath(unquote(cd[1]), cwd) : normPath(cwd, cwd)
}

// The folder git acts on: `git -C X ...` wins over the command's folder.
export const gitDir = (command: string, cwd: string): string => {
  const base = commandDir(command, cwd)
  const flag = new RegExp(String.raw`\bgit\s+-C\s+${QUOTED_OR_BARE}`).exec(command)
  return flag?.[1] ? normPath(unquote(flag[1]), base) : base
}

const isRealTarget = (target: string) =>
  target.length > 0 &&
  // A ">" inside a quoted version spec ("pkg>=1.0") is not a redirect: its "target"
  // starts with "=" (from ">=") or carries an unbalanced quote. Neither is a real path.
  !target.startsWith('=') &&
  !/["']/.test(target) &&
  !/^(\/dev\/(null|stdout|stderr)|nul|\$null|&\d|\d)$/i.test(target) &&
  !/[$*?`]/.test(target)

const HEREDOC = /<<(-?)[ \t]*(['"]?)([A-Za-z_][\w-]*)\2[^\n]*\n/g
const HERE_STRING = /@(['"])\r?\n[\s\S]*?\r?\n\1@/g

// The command with everything that is content rather than shell syntax blanked to "_":
// heredoc bodies, PowerShell here-strings and the inside of quoted strings. Newlines and
// length are kept, so a match found here sits at the same offsets in the original.
// Without this, ".row-static > .heat" inside a CSS heredoc read as a write to ".heat".
export const maskShellContent = (command: string): string => {
  const out = command.split('')
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== '\n' && out[i] !== '\r') out[i] = '_'
  }
  for (const m of command.matchAll(HEREDOC)) {
    const bodyStart = (m.index ?? 0) + m[0].length
    let lineStart = bodyStart
    let bodyEnd = command.length
    while (lineStart < command.length) {
      const lineEnd = command.indexOf('\n', lineStart)
      const line = command.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).replace(/\r$/, '')
      if ((m[1] ? line.replace(/^\t+/, '') : line) === m[3]) {
        bodyEnd = lineStart
        break
      }
      if (lineEnd === -1) break
      lineStart = lineEnd + 1
    }
    blank(bodyStart, bodyEnd)
  }
  for (const m of command.matchAll(HERE_STRING)) blank((m.index ?? 0) + 2, (m.index ?? 0) + m[0].length - 2)
  let i = 0
  while (i < out.length) {
    const c = out[i]
    if (c === '\\') {
      i += 2
      continue
    }
    if (c === "'" || c === '"') {
      let j = i + 1
      while (j < out.length && out[j] !== c) j += c === '"' && out[j] === '\\' ? 2 : 1
      blank(i + 1, Math.min(j, out.length))
      i = j + 1
      continue
    }
    i++
  }
  return out.join('')
}

// Files a shell command writes, read from the shapes that cover most real use:
// `>`/`>>` redirects, `tee`, `sed -i`, and PowerShell's Set-Content, Add-Content
// and Out-File. Patterns run on the masked command; the target text is then read from
// the original at the same offsets. A miss lets the write through unrecorded, never blocks it.
export const shellWriteTargets = (command: string, cwd: string): string[] => {
  const base = commandDir(command, cwd)
  const masked = maskShellContent(command)
  const found: string[] = []
  // Every pattern ends with the group that holds the target, so it sits at the end of the match.
  const lastGroup = (m: RegExpMatchArray) => {
    const end = (m.index ?? 0) + m[0].length
    return command.slice(end - (m[m.length - 1] ?? '').length, end)
  }
  const add = (raw: string) => {
    const target = unquote(raw)
    if (isRealTarget(target)) found.push(normPath(target, base))
  }
  for (const m of masked.matchAll(new RegExp(String.raw`(?:^|[^<>&\d=])\d?>>?\s*${QUOTED_OR_BARE}`, 'g'))) add(lastGroup(m))
  for (const m of masked.matchAll(new RegExp(String.raw`\btee\s+(?:-a\s+|--append\s+)?${QUOTED_OR_BARE}`, 'g'))) add(lastGroup(m))
  const SED_SCRIPT = String.raw`(?:"[^"]*"|'[^']*'|\S+)`
  const sed = new RegExp(String.raw`\bsed\s+(?:-[a-zA-Z]*\s+)*-i\S*\s+(?:-e\s+)?${SED_SCRIPT}\s+(?:(?:-e|--expression)\s+${SED_SCRIPT}\s+)*([^;&|\n]+)`, 'g')
  for (const m of masked.matchAll(sed)) {
    for (const file of lastGroup(m).trim().split(/\s+/)) if (!file.startsWith('-')) add(file)
  }
  for (const m of masked.matchAll(new RegExp(String.raw`\b(?:Set-Content|Add-Content|Out-File)\b(?:\s+-(?:Path|FilePath|LiteralPath))?\s+${QUOTED_OR_BARE}`, 'gi'))) add(lastGroup(m))
  return [...new Set(found)].slice(0, MAX_SHELL_TARGETS)
}

// A path-like claim is normalised like a file; anything else (port:3000) is a name.
export const normResource = (resource: string, cwd: string): string => {
  const trimmed = oneLine(resource).slice(0, MAX_RESOURCE_CHARS)
  const isPathLike = /[\\/]/.test(trimmed) || /^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('.') || /\.\w{1,8}$/.test(trimmed)
  return isPathLike && !/^\w+:\d+$/.test(trimmed) ? normPath(trimmed, cwd) : trimmed.toLowerCase()
}

const covers = (outer: string, inner: string) => inner === outer || inner.startsWith(`${outer.replace(/\/$/, '')}/`)

export type ClaimConflict = { peer: SessionRecord; claim: Claim }

// A file inside a folder a live peer claimed.
export const claimConflict = (peers: readonly SessionRecord[], path: string): ClaimConflict | null => {
  for (const peer of peers) {
    const claim = (peer.claims ?? []).find(c => covers(c.resource, path))
    if (claim) return { peer, claim }
  }
  return null
}

// Peer claims that overlap what this session wants, in either direction:
// claiming src/ while a peer holds src/api.py is still a clash.
export const overlappingClaims = (peers: readonly SessionRecord[], resources: readonly string[]): ClaimConflict[] =>
  peers.flatMap(peer =>
    (peer.claims ?? [])
      .filter(c => resources.some(r => covers(c.resource, r) || covers(r, c.resource)))
      .map(claim => ({ peer, claim })),
  )

export const addClaims = (record: SessionRecord, resources: readonly string[], note: string, now: number): SessionRecord => {
  const kept = (record.claims ?? []).filter(c => !resources.includes(c.resource))
  const added = resources.map(resource => ({ resource, note: oneLine(note).slice(0, MAX_NOTE_CHARS), at: now }))
  return { ...record, claims: [...added, ...kept].slice(0, MAX_CLAIMS) }
}

// branch:main means main of this repository, across all its worktrees, so it is
// stored against the shared git dir: branch:main@c:/work/app/.git.
export const branchClaim = (branch: string, common: string) => `branch:${branch.toLowerCase()}@${common}`

export const normClaim = (resource: string, cwd: string, common: string | null): string => {
  const branch = /^branch:([^@\s]+)$/i.exec(resource.trim())
  return branch?.[1] && common ? branchClaim(branch[1], common) : normResource(resource, cwd)
}

// The branch a racing git command lands on: an explicit `git push <remote> <src>[:dst]`
// names it, anything else acts on the checked-out branch.
export const gitBranch = (command: string, current: string | null): string | null => {
  const push = /\bgit\s+(?:-C\s+\S+\s+)?push\s+(?:-\S+\s+)*[^\s-]\S*\s+\+?([^\s:;&|]+)(?::([^\s;&|]+))?/.exec(command)
  return push ? (push[2] ?? push[1] ?? current) : current
}

export const branchConflict = (peers: readonly SessionRecord[], branch: string, common: string): ClaimConflict | null => {
  const wanted = branchClaim(branch, common)
  for (const peer of peers) {
    const claim = (peer.claims ?? []).find(c => c.resource === wanted)
    if (claim) return { peer, claim }
  }
  return null
}

export const addMessage = (record: SessionRecord, message: Message): SessionRecord => ({
  ...record,
  outbox: [message, ...(record.outbox ?? []).filter(m => message.at - m.at <= MESSAGE_TTL_MS)].slice(0, MAX_OUTBOX),
})

export type Delivery = { from: SessionRecord; message: Message }

// Messages for this session that it has not been shown: addressed to it by an
// id prefix of at least 8 characters, or to "all".
export const inboxFor = (peers: readonly SessionRecord[], own: SessionRecord, now: number): Delivery[] => {
  const seen = new Set(own.seen ?? [])
  return peers.flatMap(from =>
    (from.outbox ?? [])
      // A broadcast sent before this session started still matters ("deploying staging"): only expiry drops it.
      .filter(m => !seen.has(m.id) && now - m.at <= MESSAGE_TTL_MS)
      .filter(m => m.to === 'all' || (m.to.length >= 8 && own.id.startsWith(m.to)))
      .map(message => ({ from, message })),
  ).sort((a, b) => a.message.at - b.message.at)
}

export const markSeen = (record: SessionRecord, ids: readonly string[]): SessionRecord => ({
  ...record,
  seen: [...ids, ...(record.seen ?? [])].slice(0, MAX_SEEN),
})

export const inboxBlock = (deliveries: readonly Delivery[], now: number): string =>
  [
    '[peer-sessions] Messages from other Claude sessions on this machine:',
    ...deliveries.map(({ from, message }) => {
      const minutes = Math.max(0, Math.round((now - message.at) / 60_000))
      const where = `${from.repo ?? from.cwd}${from.ended ? ', session since ended' : ''}`
      return `- from ${from.id.slice(0, 8)} (${where}, doing: ${taskOf(from)}), ${minutes === 0 ? 'just now' : `${minutes} min ago`}${message.to === 'all' ? ', to all' : ''}: ${message.text}`
    }),
    'Reply with the mcp__peer-sessions__message tool (to: the sender id) if it needs an answer, and tell the user if it changes their task.',
  ].join('\n')

// A repository is one thing across its worktrees; outside git, the folder is.
export const scopeOf = (record: Pick<SessionRecord, 'common' | 'repo' | 'cwd'>): string =>
  record.common ?? record.repo ?? record.cwd

export const lastActivity = (record: SessionRecord): number => Math.max(record.started, ...Object.values(record.touched))

export const agoText = (then: number, now: number): string => {
  const minutes = Math.max(0, Math.round((now - then) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 90) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 36 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`
}

export const durationText = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 90) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  return minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`
}

// Sessions that worked in this scope and are gone, newest first.
export const trailFor = (records: readonly SessionRecord[], scope: string, liveIds: ReadonlySet<string>): SessionRecord[] =>
  records
    .filter(r => scopeOf(r) === scope && !liveIds.has(r.id) && Object.keys(r.touched).length > 0)
    .sort((a, b) => lastActivity(b) - lastActivity(a))

export const trailBlock = (trail: readonly SessionRecord[], now: number): string =>
  [
    '[peer-sessions] Earlier Claude sessions in this repository (most recent first):',
    ...trail.slice(0, MAX_TRAIL_SHOWN).map(r => {
      const files = Object.entries(r.touched).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([path]) => path)
      const extra = Object.keys(r.touched).length - files.length
      return `- ${agoText(lastActivity(r), now)}, ${r.id.slice(0, 8)}: ${taskOf(r)}\n  wrote: ${files.join(', ')}${extra > 0 ? ` and ${extra} more` : ''}`
    }),
    'Their work may be unfinished or uncommitted: check git status before assuming a clean tree. mcp__peer-sessions__history shows more.',
  ].join('\n')

export type Writer = { record: SessionRecord; at: number }

// Who last wrote `path`, among sessions other than `ownId`, within BLAME_MS.
export const lastWriter = (records: readonly SessionRecord[], path: string, ownId: string, now: number): Writer | null => {
  let best: Writer | null = null
  for (const record of records) {
    const at = record.touched[path]
    if (record.id === ownId || at === undefined || now - at > BLAME_MS) continue
    if (!best || at > best.at) best = { record, at }
  }
  return best
}

export const writersOf = (records: readonly SessionRecord[], path: string): Writer[] =>
  records
    .flatMap(record => (record.touched[path] === undefined ? [] : [{ record, at: record.touched[path] as number }]))
    .sort((a, b) => b.at - a.at)

export type PinnedNote = { note: Note; author: SessionRecord }

export const notesFor = (records: readonly SessionRecord[], scope: string, now: number): PinnedNote[] =>
  records
    .flatMap(author => (author.notes ?? []).filter(n => n.scope === scope && n.until >= now).map(note => ({ note, author })))
    .sort((a, b) => b.note.at - a.note.at)
    .slice(0, MAX_NOTES)

export const notesBlock = (pinned: readonly PinnedNote[], now: number): string =>
  [
    '[peer-sessions] Notes pinned for this repository by Claude sessions:',
    ...pinned.map(({ note, author }) => `- ${agoText(note.at, now)}, ${author.id.slice(0, 8)}${author.ended ? ' (ended)' : ''}: ${note.text}`),
  ].join('\n')

export const addNote = (record: SessionRecord, note: Note): SessionRecord => ({
  ...record,
  notes: [{ ...note, text: oneLine(note.text) }, ...(record.notes ?? []).filter(n => n.until >= note.at)].slice(0, MAX_NOTES),
})

export const removeNotes = (record: SessionRecord, id: string): SessionRecord => ({
  ...record,
  notes: id === 'all' ? [] : (record.notes ?? []).filter(n => n.id !== id),
})

export const releaseClaims = (record: SessionRecord, resources: readonly string[]): SessionRecord => ({
  ...record,
  claims: resources.length ? (record.claims ?? []).filter(c => !resources.includes(c.resource)) : [],
})

export const taskOf = (record: SessionRecord): string =>
  record.intent || (record.isTaskHidden ? 'task not shared' : 'no task typed yet')

const ago = (then: number, now: number) => {
  const minutes = Math.max(0, Math.round((now - then) / 60_000))
  return minutes === 0 ? 'just now' : `${minutes} min ago`
}

export const describePeer = (peer: SessionRecord, now: number, ownRepo: string | null): string => {
  const recent = Object.entries(peer.touched).sort((a, b) => b[1] - a[1]).slice(0, 5)
  const files = recent.length ? recent.map(([path, at]) => `${path} (${ago(at, now)})`).join(', ') : 'none yet'
  const where = peer.repo ? `${peer.repo}${peer.branch ? ` @ ${peer.branch}` : ''}` : peer.cwd
  const shared = ownRepo !== null && peer.repo === ownRepo ? ' [SAME CHECKOUT AS YOU]' : ''
  const claims = (peer.claims ?? []).map(c => `${c.resource}${c.note ? ` (${c.note})` : ''}`)
  return [
    `- ${peer.id.slice(0, 8)} in ${where}${shared}`,
    `  doing: ${taskOf(peer)}`,
    `  recent edits: ${files}`,
    ...(claims.length ? [`  claims: ${claims.join(', ')}`] : []),
  ].join('\n')
}

export const PEER_GUIDANCE = [
  'A peer in the same checkout or the same files can be overwritten by you, or can commit or push your half-done work.',
  'Before touching what a peer touched or claimed: re-read the file, prefer your own branch or git worktree, and git fetch before any push.',
  'Claim the files, folders, branches (branch:main) or resources (port:3000, db:local) you are about to work on with the mcp__peer-sessions__claim tool, so peers are warned off them.',
  'If your task overlaps a peer\'s, tell it what you are about to change with the mcp__peer-sessions__message tool (to: its 8-character id) or ask the user which session owns the work.',
  'mcp__peer-sessions__peers or /peer-sessions shows the current list.',
].join(' ')

export const peersBlock = (heading: string, peers: readonly SessionRecord[], now: number, ownRepo: string | null): string =>
  [`[peer-sessions] ${heading}`, ...peers.map(peer => describePeer(peer, now, ownRepo)), PEER_GUIDANCE].join('\n')

export const statusText = (peers: readonly SessionRecord[], ownRepo: string | null): string | undefined => {
  if (peers.length === 0) return undefined
  const inCheckout = sameCheckout(peers, ownRepo).length
  return `peers: ${peers.length} live${inCheckout ? `, ${inCheckout} in this checkout` : ''}`
}

// ---- The shared task board -------------------------------------------------

export type BoardEntry = {
  task: Task
  author: SessionRecord
  state: 'open' | 'taken' | 'done'
  holder: SessionRecord | null
  result: string | null
  finishedAt: number | null
}

// Earliest take wins, ties go to the lower session id, and a take by a session that is
// neither live nor finished counts for nothing: a crashed session releases its tasks.
const takeWinner = (records: readonly SessionRecord[], taskId: string, liveIds: ReadonlySet<string>): SessionRecord | null => {
  let best: { record: SessionRecord; at: number } | null = null
  for (const record of records) {
    if (!liveIds.has(record.id) || record.ended) continue
    const take = (record.takes ?? []).find(t => t.task === taskId)
    if (!take) continue
    if (!best || take.at < best.at || (take.at === best.at && record.id < best.record.id)) best = { record, at: take.at }
  }
  return best?.record ?? null
}

export const boardOf = (records: readonly SessionRecord[], scope: string, liveIds: ReadonlySet<string>, now: number): BoardEntry[] =>
  records
    .flatMap(author => (author.tasks ?? []).filter(t => t.scope === scope && t.until >= now).map(task => ({ task, author })))
    .sort((a, b) => a.task.at - b.task.at || (a.task.id < b.task.id ? -1 : 1))
    .map(({ task, author }): BoardEntry => {
      const finishers = records
        .map(r => ({ record: r, done: (r.finished ?? []).find(d => d.task === task.id) }))
        .filter((x): x is { record: SessionRecord; done: TaskDone } => x.done !== undefined)
        .sort((a, b) => a.done.at - b.done.at)
      const first = finishers[0]
      if (first) return { task, author, state: 'done', holder: first.record, result: first.done.result, finishedAt: first.done.at }
      const holder = takeWinner(records, task.id, liveIds)
      return { task, author, state: holder ? 'taken' : 'open', holder, result: null, finishedAt: null }
    })

// Room is made by forgetting the oldest finished tasks. An unfinished one is never dropped:
// null means the author has MAX_TASKS open and must finish some first.
export const addTasks = (record: SessionRecord, goal: string, texts: readonly string[], scope: string, now: number, nextId: () => string, doneIds: ReadonlySet<string>): SessionRecord | null => {
  const current = (record.tasks ?? []).filter(t => t.until >= now)
  const over = current.length + texts.length - MAX_TASKS
  const forgotten = new Set(current.filter(t => doneIds.has(t.id)).slice(0, Math.max(0, over)).map(t => t.id))
  if (forgotten.size < over) return null
  const added = texts.map(text => ({ id: nextId(), goal: oneLine(goal), text: oneLine(text).slice(0, MAX_TASK_TEXT), at: now, until: now + TASK_TTL_MS, scope }))
  return { ...record, tasks: [...current.filter(t => !forgotten.has(t.id)), ...added] }
}

export const doneIdsOf = (board: readonly BoardEntry[]): ReadonlySet<string> => new Set(board.filter(e => e.state === 'done').map(e => e.task.id))

export const takeTask = (record: SessionRecord, taskId: string, now: number): SessionRecord => ({
  ...record,
  takes: [...(record.takes ?? []).filter(t => t.task !== taskId), { task: taskId, at: now }].slice(-MAX_TASKS),
})

export const dropTake = (record: SessionRecord, taskId: string): SessionRecord => ({
  ...record,
  takes: (record.takes ?? []).filter(t => t.task !== taskId),
})

export const finishTask = (record: SessionRecord, taskId: string, result: string, now: number): SessionRecord => {
  const earlier = (record.finished ?? []).filter(d => d.task !== taskId && d.at >= now - TASK_TTL_MS)
  const finished = [...earlier, { task: taskId, at: now, result: oneLine(result).slice(0, MAX_RESULT_CHARS) }]
  const keptOf = (i: number) => {
    const newer = finished.length - 1 - i
    return newer < MAX_TASKS ? MAX_RESULT_CHARS : newer < SHORT_RESULTS ? OLD_RESULT_CHARS : 0
  }
  return {
    ...record,
    takes: (record.takes ?? []).filter(t => t.task !== taskId),
    finished: finished.map((d, i) => ({ ...d, result: d.result.slice(0, keptOf(i)) })),
  }
}

// A task id the model typed, matched by prefix so a shortened id still works.
export const findEntry = (board: readonly BoardEntry[], typed: string): BoardEntry | 'ambiguous' | null => {
  const id = typed.trim().toLowerCase()
  if (id.length < 3) return null
  const exact = board.find(e => e.task.id === id)
  if (exact) return exact
  const matches = board.filter(e => e.task.id.startsWith(id))
  return matches.length === 1 ? matches[0]! : matches.length > 1 ? 'ambiguous' : null
}

export const nextOpen = (board: readonly BoardEntry[], goal?: string): BoardEntry | null =>
  board.find(e => e.state === 'open' && (!goal || e.task.goal.toLowerCase() === goal.toLowerCase())) ?? null

export type NameOf = (record: SessionRecord) => string

const who = (record: SessionRecord | null, ownId: string, nameOf?: NameOf) =>
  record ? (record.id === ownId ? 'you' : nameOf ? nameOf(record) : record.id.slice(0, 8)) : 'nobody'

export const boardLine = (entry: BoardEntry, ownId: string, now: number, nameOf?: NameOf): string => {
  const head = `- ${entry.task.id} [${entry.state === 'done' ? 'done' : entry.state === 'taken' ? `taken by ${who(entry.holder, ownId, nameOf)}` : 'open'}] ${entry.task.text}`
  return entry.state === 'done' && entry.result ? `${head}
    result (${who(entry.holder, ownId, nameOf)}, ${agoText(entry.finishedAt ?? now, now)}): ${entry.result}` : head
}

export const boardBlock = (heading: string, board: readonly BoardEntry[], ownId: string, now: number, nameOf?: NameOf): string => {
  const goals = [...new Set(board.map(e => e.task.goal))]
  const lines = goals.flatMap(goal => [goal ? `Goal: ${goal}` : 'Tasks', ...board.filter(e => e.task.goal === goal).map(e => boardLine(e, ownId, now, nameOf))])
  return [`[peer-sessions] ${heading}`, ...lines, BOARD_GUIDANCE].join('\n')
}

export const BOARD_GUIDANCE =
  'Take one with the mcp__peer-sessions__task tool (action "take"), claim the files it touches, and finish it with action "done" and a short result; a session that ends without finishing releases what it took.'
