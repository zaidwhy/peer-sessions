import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { describePeer, durationText, finishTask, gitBranch, gitDir, intentFrom, MAX_RECORD_BYTES, MAX_TOUCHED, newRecord, normPath, normResource, parseRecord, racingGitVerb, recordText, shellWriteTargets, SHAPE, takeTask, type SessionRecord } from '../hooks/registry'

// The host refuses fs paths that are not absolute for the OS it runs on, so the fake home
// has to look like a real one there: a drive path on Windows, a rooted one elsewhere.
const onWindows = /^[a-zA-Z]:/.test((import.meta as { dir?: string }).dir ?? '')
const HOME = onWindows ? 'C:/Users/dev' : '/home/dev'
const DIR = `${HOME}/.claude/peer-sessions`
const OWN_ID = 'aaaaaaaa-own-session'
const PEER_ID = 'bbbbbbbb-peer-session'

type File = { text: string; mtimeMs: number }

// The engine beneath the mod: an in-memory disk, one repo at C:/work/app on main.
// The engine hands fs paths over in the platform's own spelling; key the disk on one.
const key = (path: string) => path.replace(/\\/g, '/')

function world(on: On, options: { repo?: string | null; isDiskBroken?: boolean } = {}) {
  const clock = mock.clock(on)
  mock.env(on, { HOME })
  const files = new Map<string, File>()
  const statuses: (string | undefined)[] = []
  const ranTools: string[] = []
  const toasts: string[] = []
  const submitted: string[] = []
  const repo = options.repo === undefined ? 'C:/work/app' : options.repo

  on('session.id', () => ({ value: OWN_ID }))
  on('session.cwd', () => ({ value: 'C:\\work\\app' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('command.register', () => ({ value: { command: 'peer-sessions' } }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('tool.register', (_, e) => ({ value: { tool: `mcp__peer-sessions__${e.name}` } }))
  // The session's folder is the repo `repo`; C:/work/other is a second repo a `git -C` can reach.
  on('process.run', (_, e) => {
    const dir = key(e.init?.cwd ?? '').toLowerCase()
    const top = dir.startsWith('c:/work/other') ? 'C:/work/other' : repo
    return {
      value: top
        ? { exitCode: 0, stdout: `${top}\nmain\n${top}/.git\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
        : { exitCode: 128, stdout: '', stderr: 'not a git repository', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })
  on('fs.write', (_, e) => {
    if (options.isDiskBroken) return { deny: 'disk gone' }
    files.set(key(e.path), { text: e.text, mtimeMs: clock.now() })
    return { value: undefined }
  })
  on('fs.read', (_, e) => {
    const file = files.get(key(e.path))
    return file ? { value: file.text } : { deny: `ENOENT: ${e.path}` }
  })
  on('fs.list', (_, e) => {
    if (options.isDiskBroken) return { deny: 'disk gone' }
    const dir = key(e.path)
    return { value: [...files.entries()]
      .filter(([path]) => path.startsWith(`${dir}/`))
      .map(([path, file]) => ({
        name: path.slice(dir.length + 1),
        kind: 'file' as const,
        size: file.text.length,
        mtimeMs: file.mtimeMs,
        isLink: false,
      })) }
  })
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text, context: e.context }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId, kind: 'engine' as const, ref: 0 }))
  on('turn.complete', (_, e) => e as never)
  on('tool.call', (_, e) => {
    ranTools.push(e.tool)
    return { result: {} }
  })

  const seedPeer = (fields: Record<string, unknown> = {}) =>
    files.set(`${DIR}/${PEER_ID}.json`, {
      mtimeMs: clock.now(),
      text: JSON.stringify({
        shape: SHAPE,
        id: PEER_ID,
        cwd: 'c:/work/app',
        repo: 'c:/work/app',
        branch: 'main',
        started: clock.now(),
        intent: 'refactor the invoice parser',
        touched: { 'c:/work/app/src/invoice.py': clock.now() },
        ...fields,
      }),
    })

  const ownRecord = () => JSON.parse(files.get(`${DIR}/${OWN_ID}.json`)?.text ?? 'null')

  return { clock, files, statuses, ranTools, toasts, submitted, seedPeer, ownRecord }
}

const typed = (text: string) => ({ text, origin: { kind: 'composer' as const }, wait: false })
const start = { cwd: 'C:\\work\\app', surface: 'terminal' as const, isInteractive: true }

test('paths are one spelling per file on Windows, untouched elsewhere', () => {
  expect(normPath('C:\\Work\\App\\src\\Invoice.py', 'C:/work')).toBe('c:/work/app/src/invoice.py')
  expect(normPath('src/../src/./a.py', 'C:\\work\\app')).toBe('c:/work/app/src/a.py')
  expect(normPath('/home/dev/App.py', '/home/dev')).toBe('/home/dev/App.py')
})

test('Windows path identity: case and slash direction unify; junctions and 8.3 names do not', () => {
  // The same file via mixed case and slash direction normalizes to one key, so claims and
  // edit conflicts match across those spellings.
  expect(normPath('C:\\Work\\App\\SRC\\api.py', 'C:/x')).toBe(normPath('c:/work/app/src/api.py', 'C:/x'))
  // Known limitation (NOTES-bugpass.md): normPath is pure string with no filesystem realpath,
  // so a junction or an 8.3 short name is not resolved to its real target. The same file reached
  // through Atlas\Projects (a junction to projects) counts as a different path.
  expect(normPath('C:\\Atlas\\Projects\\app\\x.py', 'C:/x')).not.toBe(normPath('C:\\Users\\Asus\\projects\\app\\x.py', 'C:/x'))
})

test('only state-changing git commands count as racing', () => {
  expect(racingGitVerb('git -C ../x commit -m "wip"')).toBe('commit')
  expect(racingGitVerb('git fetch origin && git push')).toBe('push')
  expect(racingGitVerb('git status -sb')).toBe(null)
  expect(racingGitVerb('git log --oneline -5')).toBe(null)
})

// The rest of the suite spells paths the Windows way; this pins the same readers on POSIX input, case kept.
test('shell targets, git dirs and resources keep POSIX paths and their case', () => {
  const cwd = '/work/App'
  expect(shellWriteTargets('npm test >> logs/Run.log', cwd)).toEqual(['/work/App/logs/Run.log'])
  expect(shellWriteTargets("cd ../lib && sed -i 's/a/b/' X.py", cwd)).toEqual(['/work/lib/X.py'])
  expect(gitDir('git -C ../Other commit -m x', cwd)).toBe('/work/Other')
  expect(gitDir('cd "/work/Other" && git push', cwd)).toBe('/work/Other')
  expect(normResource('src\\api\\', cwd)).toBe('/work/App/src/api')
  expect(normResource('README.md', cwd)).toBe('/work/App/README.md')
})

test('short replies and harness messages never replace the task', () => {
  expect(intentFrom('continue')).toBe(null)
  expect(intentFrom('<task-notification> <task-id>x</task-id> long enough to pass')).toBe(null)
  expect(intentFrom('/review the open pull request please')).toBe(null)
  expect(intentFrom('fix the retrieval cutoff in recall\nmore detail here')).toBe('fix the retrieval cutoff in recall')
})

test('a session registers itself and its checkout at start', async ($, on) => {
  const w = world(on)
  await $.session.start(start)

  const own = w.ownRecord()
  expect(own.id).toBe(OWN_ID)
  expect(own.repo).toBe('c:/work/app')
  expect(own.branch).toBe('main')
  expect(w.statuses.at(-1)).toBe(undefined)
})

test('the first typed prompt is briefed on live peers, later ones only on new peers', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)

  const first = await $.prompt.submit(typed('add rate limiting to the upload endpoint'))
  const brief = first.context?.join('\n') ?? ''
  expect(brief).toContain('bbbbbbbb')
  expect(brief).toContain('refactor the invoice parser')
  expect(brief).toContain('[SAME CHECKOUT AS YOU]')
  expect(w.ownRecord().intent).toBe('add rate limiting to the upload endpoint')
  expect(w.statuses.at(-1)).toBe('peers: 1 live, 1 in this checkout')

  const second = await $.prompt.submit(typed('continue'))
  expect(second.context).toBe(undefined)
  expect(w.ownRecord().intent).toBe('add rate limiting to the upload endpoint')
})

test('a notification is not mistaken for the task and gets no briefing', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)

  const result = await $.prompt.submit({
    text: '<task-notification> background build finished with exit code 0',
    origin: { kind: 'task-notification' } as never,
    wait: false,
  })
  expect(result.context).toBe(undefined)
  expect(w.ownRecord().intent).toBe('')
})

test('editing a file a live peer just edited is refused once, then allowed', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)

  const refused = await $.tool.call({ tool: 'Edit', file_path: 'C:\\work\\app\\src\\Invoice.py', old_string: 'a', new_string: 'b' })
  expect(JSON.stringify(refused)).toContain('refactor the invoice parser')
  expect(w.ranTools).toEqual([])

  await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/src/invoice.py', old_string: 'a', new_string: 'b' })
  expect(w.ranTools).toEqual(['Edit'])
  expect(Object.keys(w.ownRecord().touched)).toEqual(['c:/work/app/src/invoice.py'])
})

test('interleaving: git refusal fires once per checkout and names every sharing peer, then the retry runs', async ($, on) => {
  const w = world(on)
  // Peer B claims the src folder; peer C only shares the checkout.
  w.seedPeer({ claims: [{ resource: 'c:/work/app/src', note: 'api rewrite', at: 0 }] })
  w.files.set(`${DIR}/cccccccc-peer-session.json`, {
    mtimeMs: w.clock.now(),
    text: JSON.stringify({
      shape: SHAPE, id: 'cccccccc-peer-session', cwd: 'c:/work/app', repo: 'c:/work/app',
      branch: 'main', started: w.clock.now(), intent: 'run the migration', touched: {},
    }),
  })
  await $.session.start(start)

  // Edit inside B's claim -> refused once, naming the claim; the retry runs.
  const edit = await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/src/api.py', old_string: 'a', new_string: 'b' })
  expect(JSON.stringify(edit)).toContain('api rewrite')
  expect(w.ranTools).toEqual([])
  await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/src/api.py', old_string: 'a', new_string: 'b' })
  expect(w.ranTools).toEqual(['Edit'])

  // git commit: two peers share the checkout, but the refusal is keyed per (repo, verb), so it
  // fires ONCE naming both peers, and the single retry goes through (the "run again" promise holds).
  const commit1 = await $.tool.call({ tool: 'Bash', command: 'git commit -am wip' })
  const text = JSON.stringify(commit1)
  expect(text).toContain('git commit')
  expect(text).toContain('bbbbbbbb')
  expect(text).toContain('cccccccc') // both sharing peers named in the one refusal
  expect(w.ranTools).toEqual(['Edit'])
  await $.tool.call({ tool: 'Bash', command: 'git commit -am wip' })
  expect(w.ranTools).toEqual(['Edit', 'Bash']) // one retry runs, regardless of peer count
})

test('a peer that stopped heartbeating no longer blocks anything', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)
  await w.clock.advance(10 * 60_000)

  await $.tool.call({ tool: 'Write', file_path: 'C:/work/app/src/invoice.py', content: 'x' })
  expect(w.ranTools).toEqual(['Write'])
})

test('an ended peer is ignored even while its file is fresh', async ($, on) => {
  const w = world(on)
  w.seedPeer({ ended: true })
  await $.session.start(start)

  await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/src/invoice.py', old_string: 'a', new_string: 'b' })
  expect(w.ranTools).toEqual(['Edit'])
})

test('git commit in a checkout a live peer shares is refused once; git status is never refused', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)

  await $.tool.call({ tool: 'Bash', command: 'git status -sb' })
  expect(w.ranTools).toEqual(['Bash'])

  const refused = await $.tool.call({ tool: 'Bash', command: 'git add -A && git commit -m "wip"' })
  expect(JSON.stringify(refused)).toContain('checkout this git commit acts on')
  expect(w.ranTools).toEqual(['Bash'])

  await $.tool.call({ tool: 'Bash', command: 'git add -A && git commit -m "wip"' })
  expect(w.ranTools).toEqual(['Bash', 'Bash'])
})

test('a peer in a different checkout (its own worktree) does not block git', async ($, on) => {
  const w = world(on)
  w.seedPeer({ repo: 'c:/work/app-feature', cwd: 'c:/work/app-feature' })
  await $.session.start(start)

  await $.tool.call({ tool: 'Bash', command: 'git push origin main' })
  expect(w.ranTools).toEqual(['Bash'])
})

test('outside a git repo nothing about git is refused', async ($, on) => {
  const w = world(on, { repo: null })
  w.seedPeer()
  await $.session.start(start)

  await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
  expect(w.ranTools).toEqual(['Bash'])
})

test('the heartbeat keeps the record fresh and session end writes a tombstone', async ($, on) => {
  const w = world(on)
  await $.session.start(start)
  const before = w.files.get(`${DIR}/${OWN_ID}.json`)?.mtimeMs ?? 0

  await w.clock.advance(61_000)
  expect(w.files.get(`${DIR}/${OWN_ID}.json`)?.mtimeMs ?? 0).toBeGreaterThan(before)

  await $.session.end({ reason: 'prompt_input_exit', sessionId: OWN_ID, resume: {} as never })
  expect(w.ownRecord().ended).toBe(true)
})

test('a broken registry never blocks a tool call or a prompt', async ($, on) => {
  const w = world(on, { isDiskBroken: true })
  await $.session.start(start)

  await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/a.py', old_string: 'a', new_string: 'b' })
  expect(w.ranTools).toEqual(['Edit'])
  const prompt = await $.prompt.submit(typed('add rate limiting to the upload endpoint'))
  expect(prompt.text).toBe('add rate limiting to the upload endpoint')
})

test('/peer-sessions lists live peers', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  on('command.run', () => ({ text: 'engine' }))
  await $.session.start(start)

  const ran = await $.command.run({ command: 'peer-sessions', args: '', origin: { kind: 'composer' } } as never)
  expect(ran.text).toContain('1 other live session(s):')
  expect(ran.text).toContain('refactor the invoice parser')
})

const CWD = 'C:/work/app'

test('shell writes are read from redirects, tee, sed -i and PowerShell content cmdlets', () => {
  expect(shellWriteTargets('npm test >> logs/run.log 2>&1', CWD)).toEqual(['c:/work/app/logs/run.log'])
  expect(shellWriteTargets("cd ../lib && sed -i 's/a/b/' x.py y.py", CWD)).toEqual(['c:/work/lib/x.py', 'c:/work/lib/y.py'])
  expect(shellWriteTargets('make 2>&1 | tee -a "build out.txt"', CWD)).toEqual(['c:/work/app/build out.txt'])
  expect(shellWriteTargets('Add-Content -Path notes.md -Value done', CWD)).toEqual(['c:/work/app/notes.md'])
  expect(shellWriteTargets('echo hi > /dev/null; ls 2>/dev/null; echo $x > $target', CWD)).toEqual([])
  expect(shellWriteTargets('git log --oneline -5', CWD)).toEqual([])
})

test('version specifiers and comparisons inside args are not read as redirect targets', () => {
  // A ">" inside a quoted pip/npm version spec is not a shell redirect; it must not
  // become a phantom write target (seen live as a stray "=3.14.0\"" edit).
  expect(shellWriteTargets('pip install "numpy>=3.14.0"', CWD)).toEqual([])
  expect(shellWriteTargets("pip install 'torch>=2.1'", CWD)).toEqual([])
  expect(shellWriteTargets('pip install "pkg>1.0"', CWD)).toEqual([])
  expect(shellWriteTargets('uv add "fastapi>=0.110,<0.120"', CWD)).toEqual([])
  // A genuine redirect next to a version spec is still caught.
  expect(shellWriteTargets('pip install "numpy>=3.14.0" > install.log', CWD)).toEqual(['c:/work/app/install.log'])
})

test('operators and fd-dups inside commands are not read as redirect targets', () => {
  // Safe via the char class (digit / & / = before >) or the quote/= guard in isRealTarget.
  expect(shellWriteTargets('make 2>&1', CWD)).toEqual([])
  expect(shellWriteTargets('echo hi >&2', CWD)).toEqual([])
  expect(shellWriteTargets('Get-Item x 2>$null', CWD)).toEqual([])
  expect(shellWriteTargets('node -e "const f = a => a+1"', CWD)).toEqual([]) // "=" before ">" is excluded
  expect(shellWriteTargets('python -c "cb = lambda x: x->y"', CWD)).toEqual([]) // captured "y\"" carries a quote
  // Genuine redirects still captured.
  expect(shellWriteTargets('run > out.txt', CWD)).toEqual(['c:/work/app/out.txt'])
  expect(shellWriteTargets('run >> logs/app.log', CWD)).toEqual(['c:/work/app/logs/app.log'])
  // A ">" inside a quoted awk/jq program is a comparison, not a redirect.
  expect(shellWriteTargets("awk '$1 > 5.5 {print}' data", CWD)).toEqual([])
  expect(shellWriteTargets("jq '.items[] | select(.n > limit)' in.json > out.json", CWD)).toEqual(['c:/work/app/out.json'])
})

test('heredoc bodies and quoted code are content, not redirects', () => {
  // Seen live 2026-11-19: a CSS heredoc (".row-static > .heat") and a python heredoc holding
  // JSX ("<text ...>" then "{text}") were recorded as edits to files named ".heat" and "{text}".
  const css = "cd C:/work/app/src && cat > budget.css <<'XEOF'\n.row-static > .heat {\n  margin-left: auto;\n}\nXEOF"
  expect(shellWriteTargets(css, CWD)).toEqual(['c:/work/app/src/budget.css'])
  const py = [
    "python - <<'PYEOF'",
    "s = '''<text x=\"18\">",
    '  {text}',
    "</text>'''",
    "open('a.tsx','w').write(s)",
    'PYEOF',
  ].join('\n')
  expect(shellWriteTargets(py, CWD)).toEqual([])
  // Commands after the heredoc's closing line are scanned again.
  expect(shellWriteTargets('cat <<EOF > notes.md\nline > not-a-file\nEOF\nrun >> after.log', CWD))
    .toEqual(['c:/work/app/notes.md', 'c:/work/app/after.log'])
  expect(shellWriteTargets('cat <<-EOF\n\ta > b\n\tEOF', CWD)).toEqual([])
  // PowerShell here-strings and quoted script code.
  expect(shellWriteTargets("$t = @'\nif ($a > $b) { x > y.txt }\n'@\nSet-Content -Path out.md -Value $t", CWD)).toEqual(['c:/work/app/out.md'])
  expect(shellWriteTargets('node -e "if (a > b) console.log(1)"', CWD)).toEqual([])
  expect(shellWriteTargets('echo "a > b" > real.txt', CWD)).toEqual(['c:/work/app/real.txt'])
  expect(shellWriteTargets(`echo 'it''s' > "two words.txt"`, CWD)).toEqual(['c:/work/app/two words.txt'])
})

test('sed with several -e scripts names only the files', () => {
  // Seen live: the second script ("s/\[0u64;4\]/[0u64;1]/") and a bare "-e" were recorded as files.
  expect(shellWriteTargets(String.raw`sed -i -e 's/^a.*/b/' -e 's/\[0u64;4\]/[0u64;1]/' dp3s.rs; rustc dp3s.rs`, CWD))
    .toEqual(['c:/work/app/dp3s.rs'])
  // A script with shell-escaped quotes still yields the file.
  expect(shellWriteTargets(`sed -i 's/the author'"'"'s README/the NOTICE/' README.md`, CWD)).toEqual(['c:/work/app/readme.md'])
})

test('git targets the folder -C or a leading cd names', () => {
  expect(gitDir('git -C ../other commit -m x', CWD)).toBe('c:/work/other')
  expect(gitDir('cd "C:/work/other" && git push', CWD)).toBe('c:/work/other')
  expect(gitDir('git push', CWD)).toBe('c:/work/app')
})

test('claims are paths when they look like paths, names otherwise', () => {
  expect(normResource('src\\api\\', CWD)).toBe('c:/work/app/src/api')
  expect(normResource('README.md', CWD)).toBe('c:/work/app/readme.md')
  expect(normResource('Port:3000', CWD)).toBe('port:3000')
  expect(normResource('localhost:3000', CWD)).toBe('localhost:3000')
})

test('a shell append to a file a live peer just edited is refused once', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)

  const refused = await $.tool.call({ tool: 'Bash', command: 'echo "# note" >> src/invoice.py' })
  expect(JSON.stringify(refused)).toContain('refactor the invoice parser')
  expect(w.ranTools).toEqual([])

  await $.tool.call({ tool: 'Bash', command: 'echo "# note" >> src/invoice.py' })
  expect(w.ranTools).toEqual(['Bash'])
  expect(Object.keys(w.ownRecord().touched)).toContain('c:/work/app/src/invoice.py')
})

test('editing inside a folder a live peer claimed is refused once, naming the claim', async ($, on) => {
  const w = world(on)
  w.seedPeer({ touched: {}, claims: [{ resource: 'c:/work/app/src/api', note: 'auth rewrite', at: 0 }] })
  await $.session.start(start)

  const refused = await $.tool.call({ tool: 'Write', file_path: 'C:/work/app/src/api/routes.py', content: 'x' })
  expect(JSON.stringify(refused)).toContain('auth rewrite')
  expect(w.ranTools).toEqual([])

  await $.tool.call({ tool: 'Write', file_path: 'C:/work/app/src/api/routes.py', content: 'x' })
  await $.tool.call({ tool: 'Write', file_path: 'C:/work/app/src/apiary.py', content: 'x' })
  expect(w.ranTools).toEqual(['Write', 'Write'])
})

test('the claim tool records claims and reports overlaps with peers', async ($, on) => {
  const w = world(on)
  w.seedPeer({ claims: [{ resource: 'port:3000', note: 'dev server', at: 0 }] })
  await $.session.start(start)

  const ran = await $.tool.call({ tool: 'mcp__peer-sessions__claim', resources: ['src/', 'Port:3000'], note: 'billing work' })
  const text = JSON.stringify(ran)
  expect(text).toContain('port:3000 is held by bbbbbbbb (dev server)')
  expect(w.ownRecord().claims.map((c: { resource: string }) => c.resource)).toEqual(['c:/work/app/src', 'port:3000'])

  await $.tool.call({ tool: 'mcp__peer-sessions__claim', resources: ['port:3000'], release: true })
  expect(w.ownRecord().claims.map((c: { resource: string }) => c.resource)).toEqual(['c:/work/app/src'])

  await $.session.end({ reason: 'prompt_input_exit', sessionId: OWN_ID, resume: {} as never })
  expect(w.ownRecord().claims).toEqual([])
})

test('git -C into a checkout a live peer shares is refused even from outside any repo', async ($, on) => {
  const w = world(on, { repo: null })
  w.seedPeer({ repo: 'c:/work/other', cwd: 'c:/work/other' })
  await $.session.start(start)

  await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
  expect(w.ranTools).toEqual(['Bash'])

  const refused = await $.tool.call({ tool: 'Bash', command: 'git -C C:/work/other push' })
  expect(JSON.stringify(refused)).toContain('c:/work/other')
  expect(w.ranTools).toEqual(['Bash'])
})

test('the peers tool lists peers with their claims, and this session\'s own', async ($, on) => {
  const w = world(on)
  w.seedPeer({ claims: [{ resource: 'db:local', note: 'migrations', at: 0 }] })
  await $.session.start(start)
  await $.tool.call({ tool: 'mcp__peer-sessions__claim', resources: ['src/billing/'] })

  const text = JSON.stringify(await $.tool.call({ tool: 'mcp__peer-sessions__peers' }))
  expect(text).toContain('claims: db:local (migrations)')
  expect(text).toContain('This session claims: c:/work/app/src/billing')
})

type Out = { id: string; to: string; text: string; at: number }
const contextOf = (ran: unknown) => ((ran as { context?: string[] }).context ?? []).join('\n')

test('the branch a racing git command lands on', () => {
  expect(gitBranch('git push origin feature:main', 'feature')).toBe('main')
  expect(gitBranch('git push -u origin feat', 'main')).toBe('feat')
  expect(gitBranch('git push', 'dev')).toBe('dev')
  expect(gitBranch('git commit -m x', 'dev')).toBe('dev')
})

test('a refusal is handed to the peer it was about', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)

  await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/src/invoice.py', old_string: 'a', new_string: 'b' })
  const outbox: Out[] = w.ownRecord().outbox
  expect(outbox.length).toBe(1)
  expect(outbox[0]?.to).toBe(PEER_ID)
  expect(outbox[0]?.text).toContain('[automatic] I was about to write c:/work/app/src/invoice.py')
})

test('a message for this session arrives with the next tool result, once', async ($, on) => {
  const w = world(on)
  await $.session.start(start)
  w.seedPeer({ outbox: [{ id: 'm1', to: 'aaaaaaaa', text: 'hold off src/billing, mid-migration', at: w.clock.now() }] })

  const first = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(contextOf(first)).toContain('from bbbbbbbb')
  expect(contextOf(first)).toContain('hold off src/billing, mid-migration')
  expect(w.ownRecord().seen).toEqual(['m1'])

  await w.clock.advance(11_000)
  const second = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(contextOf(second)).toBe('')
})

test('messages to all arrive, recent ones from before this session too; ones for others or expired do not', async ($, on) => {
  const w = world(on)
  await w.clock.set(40 * 60_000)
  await $.session.start(start)
  const now = w.clock.now()
  w.seedPeer({
    outbox: [
      { id: 'all1', to: 'all', text: 'deploying staging now', at: now },
      { id: 'other', to: 'cccccccc', text: 'not for you', at: now },
      { id: 'early', to: 'all', text: 'sent before you started', at: now - 60_000 },
      { id: 'old', to: 'all', text: 'long expired', at: now - 31 * 60_000 },
    ],
  })

  const ran = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(contextOf(ran)).toContain('deploying staging now')
  expect(contextOf(ran)).not.toContain('not for you')
  expect(contextOf(ran)).toContain('sent before you started')
  expect(contextOf(ran)).not.toContain('long expired')
})

test('the typed prompt carries unread messages', async ($, on) => {
  const w = world(on)
  await $.session.start(start)
  w.seedPeer({ outbox: [{ id: 'm2', to: 'aaaaaaaa', text: 'I pushed main, pull before you commit', at: w.clock.now() }] })

  const prompt = await $.prompt.submit(typed('add rate limiting to the upload endpoint'))
  expect(prompt.context?.join('\n')).toContain('I pushed main, pull before you commit')
})

test('the message tool sends to one live peer or all, and refuses unknown ids', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)

  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__peer-sessions__message', to: 'bbbbbbbb', text: 'taking src/api' }))).toContain('Sent to session bbbbbbbb')
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__peer-sessions__message', to: 'zzzzzzzz', text: 'hi' }))).toContain('no live session id starts with zzzzzzzz')
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__peer-sessions__message', to: 'bb', text: 'hi' }))).toContain('at least 8 characters')
  await $.tool.call({ tool: 'mcp__peer-sessions__message', to: 'all', text: 'running migrations' })

  const outbox: Out[] = w.ownRecord().outbox
  expect(outbox.map(m => [m.to, m.text])).toEqual([['all', 'running migrations'], ['bbbbbbbb', 'taking src/api']])
})

test('reading the file after the peer edited it means no refusal', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)
  await w.clock.advance(1_000)

  await $.tool.call({ tool: 'Read', file_path: 'C:/work/app/src/invoice.py' })
  await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/src/invoice.py', old_string: 'a', new_string: 'b' })
  expect(w.ranTools).toEqual(['Read', 'Edit'])
})

test('a read from before the peer edit still gets the refusal', async ($, on) => {
  const w = world(on)
  await $.session.start(start)
  await $.tool.call({ tool: 'Read', file_path: 'C:/work/app/src/invoice.py' })
  await w.clock.advance(1_000)
  w.seedPeer()

  const refused = await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/src/invoice.py', old_string: 'a', new_string: 'b' })
  expect(JSON.stringify(refused)).toContain('refactor the invoice parser')
  expect(w.ranTools).toEqual(['Read'])
})

test('a branch a peer claimed from another worktree refuses a push to it, not a checkout', async ($, on) => {
  const w = world(on)
  w.seedPeer({ repo: 'c:/work/app-wt', cwd: 'c:/work/app-wt', claims: [{ resource: 'branch:main@c:/work/app/.git', note: 'release cut', at: 0 }] })
  await $.session.start(start)

  const refused = await $.tool.call({ tool: 'Bash', command: 'git push origin main' })
  expect(JSON.stringify(refused)).toContain('Branch main of this repository is claimed')
  expect(JSON.stringify(refused)).toContain('release cut')

  await $.tool.call({ tool: 'Bash', command: 'git checkout main' })
  await $.tool.call({ tool: 'Bash', command: 'git push origin main' })
  expect(w.ranTools).toEqual(['Bash', 'Bash'])
})

test('claiming branch:main ties it to this repository', async ($, on) => {
  const w = world(on)
  await $.session.start(start)

  await $.tool.call({ tool: 'mcp__peer-sessions__claim', resources: ['branch:main'], note: 'release' })
  expect(w.ownRecord().claims.map((c: { resource: string }) => c.resource)).toEqual(['branch:main@c:/work/app/.git'])
})

test('a headless (-p) or phone prompt is the task; a peer delivery is not', async ($, on) => {
  const w = world(on)
  await $.session.start(start)

  await $.prompt.submit({ text: 'summarise the failing CI jobs on main', origin: { kind: 'sdk' } as never, wait: false })
  expect(w.ownRecord().intent).toBe('summarise the failing CI jobs on main')

  await $.prompt.submit({ text: 'Another Claude session sent a message: please stop editing', origin: { kind: 'peer' } as never, wait: false })
  expect(w.ownRecord().intent).toBe('summarise the failing CI jobs on main')
})

test('a notification prompt carries the inbox without becoming the task', async ($, on) => {
  const w = world(on)
  await $.session.start(start)
  await $.prompt.submit(typed('add rate limiting to the upload endpoint'))
  w.seedPeer({ outbox: [{ id: 'm3', to: 'aaaaaaaa', text: 'PONG from B', at: w.clock.now() }] })

  const woke = await $.prompt.submit({ text: '<task-notification> background job finished', origin: { kind: 'task-notification' } as never, wait: false })
  expect(woke.context?.join('\n')).toContain('PONG from B')
  expect(w.ownRecord().intent).toBe('add rate limiting to the upload endpoint')
})

test('a message from a session that has since ended still arrives, marked as ended', async ($, on) => {
  const w = world(on)
  await $.session.start(start)
  w.seedPeer({ ended: true, outbox: [{ id: 'm4', to: 'aaaaaaaa', text: 'I pushed main, pull before you commit', at: w.clock.now() }] })
  await w.clock.advance(5 * 60_000)
  w.files.set(`${DIR}/${PEER_ID}.json`, { ...w.files.get(`${DIR}/${PEER_ID}.json`)!, mtimeMs: w.clock.now() - 4 * 60_000 })

  const ran = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(contextOf(ran)).toContain('I pushed main, pull before you commit')
  expect(contextOf(ran)).toContain('session since ended')
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__peer-sessions__peers' }))).toContain('No other live Claude sessions')
})

test('warn mode lets the colliding edit run and tells the model afterwards', { options: { mode: 'warn' } }, async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)

  const ran = await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/src/invoice.py', old_string: 'a', new_string: 'b' })
  expect(w.ranTools).toEqual(['Edit'])
  expect(contextOf(ran)).toContain('(warn mode: the call ran anyway)')
  expect(w.toasts.join('\n')).toContain('warned about Edit')
})

test('refuse mode shows a toast for the person as well', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)

  await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/src/invoice.py', old_string: 'a', new_string: 'b' })
  expect(w.toasts.join('\n')).toContain('held back Edit')
})

test('with shareTask off the task line never reaches the registry', { options: { shareTask: false } }, async ($, on) => {
  const w = world(on)
  await $.session.start(start)

  await $.prompt.submit(typed('rotate the production database credentials'))
  expect(w.ownRecord().intent).toBe('')
  expect(w.ownRecord().isTaskHidden).toBe(true)
  expect(JSON.stringify(w.files.get(`${DIR}/${OWN_ID}.json`))).not.toContain('credentials')
  expect(describePeer(w.ownRecord(), w.clock.now(), null)).toContain('doing: task not shared')
})

test('the person can message, claim and release from /peer-sessions', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  on('command.run', () => ({ text: 'engine' }))
  await $.session.start(start)
  const run = (args: string) => $.command.run({ command: 'peer-sessions', args, origin: { kind: 'composer' } } as never)

  expect((await run('msg bbbbbbbb please leave src/api to me')).text).toContain('Sent to session bbbbbbbb')
  expect(w.ownRecord().outbox[0].text).toBe('please leave src/api to me')
  expect((await run('claim src/api port:3000')).text).toContain('Claimed: c:/work/app/src/api, port:3000')
  expect((await run('release port:3000')).text).toContain('Released: port:3000')
  expect(w.ownRecord().claims.map((c: { resource: string }) => c.resource)).toEqual(['c:/work/app/src/api'])
  expect((await run('help')).text).toContain('/peer-sessions msg <id|all> <text>')
  expect((await run('frobnicate')).text).toContain('Unknown: frobnicate.')
})

test('an arriving message raises a toast', async ($, on) => {
  const w = world(on)
  await $.session.start(start)
  w.seedPeer({ outbox: [{ id: 'm5', to: 'all', text: 'staging is down, do not deploy', at: w.clock.now() }] })

  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(w.toasts.join('\n')).toContain('from bbbbbbbb: staging is down, do not deploy')
})

const BAND = {
  plugin: 'peer-sessions',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 } },
} as const

test('the band names peers in this checkout and the latest message, on every surface', async ($, on) => {
  const w = world(on)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  w.seedPeer({ outbox: [{ id: 'm6', to: 'aaaaaaaa', text: 'pushing main in 5 min', at: w.clock.now() }] })
  await $.session.start(start)
  await $.prompt.submit(typed('add rate limiting to the upload endpoint'))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface } as never)
    expect((await ui.find({ type: 'Text', text: /in this checkout/ }))?.text).toContain('1 other session in this checkout (bbbbbbbb on main: refactor the invoice parser)')
    expect((await ui.find({ type: 'Text', text: /pushing main in 5 min/ }))).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  await ui.press({ key: 'dismiss' })
  expect(await ui.find({ type: 'Text', text: /pushing main/ })).toBeUndefined()
  await ui.unmount()
})

test('the band stays out of the way when nothing is shared', async ($, on) => {
  world(on)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.start(start)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

const HOUR = 3_600_000
const COMMON = 'c:/work/app/.git'

// A second record on the in-memory disk, for trails with more than one earlier session.
function seedOther(w: ReturnType<typeof world>, id: string, fields: Record<string, unknown>) {
  w.files.set(`${DIR}/${id}.json`, {
    mtimeMs: w.clock.now(),
    text: JSON.stringify({ shape: SHAPE, id, cwd: 'c:/work/app', repo: 'c:/work/app', branch: 'main', common: COMMON, started: 0, intent: '', touched: {}, ...fields }),
  })
}

test('the first prompt in a repository hears what earlier sessions there did', async ($, on) => {
  const w = world(on)
  await w.clock.set(10 * 24 * HOUR)
  const now = w.clock.now()
  seedOther(w, 'cccccccc-ended', { ended: true, started: now - 3 * HOUR, intent: 'migrate the users table to uuid keys', touched: { 'c:/work/app/db/migrate.py': now - 2 * HOUR } })
  seedOther(w, 'dddddddd-elsewhere', { ended: true, repo: 'c:/work/other', common: 'c:/work/other/.git', intent: 'unrelated work in another repo', touched: { 'c:/work/other/x.py': now - HOUR } })
  await $.session.start(start)

  const brief = (await $.prompt.submit(typed('add rate limiting to the upload endpoint'))).context?.join(' ') ?? ''
  expect(brief).toContain('Earlier Claude sessions in this repository')
  expect(brief).toContain('2 h ago, cccccccc: migrate the users table to uuid keys')
  expect(brief).toContain('wrote: c:/work/app/db/migrate.py')
  expect(brief).not.toContain('unrelated work in another repo')
})

test('the first write to a file says which session wrote it last, once', async ($, on) => {
  const w = world(on)
  await w.clock.set(10 * 24 * HOUR)
  const now = w.clock.now()
  seedOther(w, 'cccccccc-ended', { ended: true, intent: 'migrate the users table to uuid keys', touched: { 'c:/work/app/db/migrate.py': now - 3 * HOUR } })
  await $.session.start(start)

  const first = await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/db/migrate.py', old_string: 'a', new_string: 'b' })
  expect(w.ranTools).toEqual(['Edit'])
  expect(contextOf(first)).toContain('last written 3 h ago by session cccccccc (session since ended), doing: migrate the users table to uuid keys')

  const second = await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/db/migrate.py', old_string: 'b', new_string: 'c' })
  expect(contextOf(second)).not.toContain('last written')
})

test('a write older than a day is not worth mentioning', async ($, on) => {
  const w = world(on)
  await w.clock.set(10 * 24 * HOUR)
  seedOther(w, 'cccccccc-ended', { ended: true, intent: 'old work', touched: { 'c:/work/app/db/migrate.py': w.clock.now() - 30 * HOUR } })
  await $.session.start(start)

  const ran = await $.tool.call({ tool: 'Edit', file_path: 'C:/work/app/db/migrate.py', old_string: 'a', new_string: 'b' })
  expect(contextOf(ran)).not.toContain('last written')
})

test('a pinned note reaches sessions in the repository, outlives its author, and expires', async ($, on) => {
  const w = world(on)
  await w.clock.set(10 * 24 * HOUR)
  const now = w.clock.now()
  seedOther(w, 'cccccccc-ended', {
    ended: true,
    notes: [
      { id: 'n1', text: 'staging DB credentials were rotated, use the new .env.staging', at: now - HOUR, until: now + 23 * HOUR, scope: COMMON },
      { id: 'n2', text: 'this one has expired', at: now - 30 * HOUR, until: now - 6 * HOUR, scope: COMMON },
      { id: 'n3', text: 'note for another repo', at: now - HOUR, until: now + HOUR, scope: 'c:/work/other/.git' },
    ],
  })
  await $.session.start(start)

  const brief = (await $.prompt.submit(typed('add rate limiting to the upload endpoint'))).context?.join(' ') ?? ''
  expect(brief).toContain('cccccccc (ended): staging DB credentials were rotated, use the new .env.staging')
  expect(brief).not.toContain('this one has expired')
  expect(brief).not.toContain('note for another repo')
})

test('pin and unpin from the tool; a live session gets a new note with its next prompt', async ($, on) => {
  const w = world(on)
  await $.session.start(start)
  await $.prompt.submit(typed('add rate limiting to the upload endpoint'))

  const pinned = JSON.stringify(await $.tool.call({ tool: 'mcp__peer-sessions__pin', text: 'do not touch the flaky e2e suite today', hours: 8 }))
  expect(pinned).toContain('for 8 h')
  const note = w.ownRecord().notes[0]
  expect(note.scope).toBe(COMMON)
  expect(note.until - note.at).toBe(8 * HOUR)

  seedOther(w, 'eeeeeeee-live', { notes: [{ id: 'n9', text: 'merging the auth branch at 5pm', at: w.clock.now(), until: w.clock.now() + HOUR, scope: COMMON }] })
  await w.clock.advance(61_000)
  const later = (await $.prompt.submit(typed('now add tests for the rate limiter'))).context?.join(' ') ?? ''
  expect(later).toContain('merging the auth branch at 5pm')
  expect(later).not.toContain('flaky e2e suite')

  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__peer-sessions__pin', unpin: note.id }))).toContain(`Unpinned ${note.id}`)
  expect(w.ownRecord().notes).toEqual([])
})

test('history names every session that wrote a file, this one included', async ($, on) => {
  const w = world(on)
  await w.clock.set(10 * 24 * HOUR)
  const now = w.clock.now()
  seedOther(w, 'cccccccc-ended', { ended: true, intent: 'first pass at the parser', touched: { 'c:/work/app/src/parse.py': now - 5 * HOUR } })
  await $.session.start(start)
  await $.prompt.submit(typed('second pass at the parser edge cases'))
  await $.tool.call({ tool: 'Write', file_path: 'C:/work/app/src/parse.py', content: 'x' })

  const text = JSON.stringify(await $.tool.call({ tool: 'mcp__peer-sessions__history', path: 'src/parse.py' }))
  expect(text).toContain('just now, aaaaaaaa (this session): second pass at the parser edge cases')
  expect(text).toContain('5 h ago, cccccccc (ended): first pass at the parser')
})

test('wait_for returns once a peer gives the branch back', async ($, on) => {
  const w = world(on)
  w.seedPeer({ common: COMMON, claims: [{ resource: `branch:main@${COMMON}`, note: 'release cut', at: 0 }] })
  await $.session.start(start)

  const pending = $.tool.call({ tool: 'mcp__peer-sessions__wait_for', target: 'branch:main', timeoutSeconds: 60 })
  await w.clock.advance(5_000)
  w.seedPeer({ common: COMMON, claims: [] })
  await w.clock.advance(5_000)
  expect(JSON.stringify(await pending)).toContain(`branch:main@${COMMON} was released after 6 s`)
})

const PORT_HELD = { common: COMMON, claims: [{ resource: 'port:3000', note: 'dev server', at: 0 }] }

// Holds the claim fresh while the clock moves, as a live peer's heartbeat would.
async function holdFor(w: ReturnType<typeof world>, ms: number, fields: Record<string, unknown> = PORT_HELD) {
  for (let t = 0; t < ms; t += 5_000) {
    w.seedPeer(fields)
    await w.clock.advance(5_000)
  }
}

test('wait_for hands a long wait to a watch that wakes the idle session when the claim clears', async ($, on) => {
  const w = world(on)
  w.seedPeer(PORT_HELD)
  await $.session.start(start)

  const pending = $.tool.call({ tool: 'mcp__peer-sessions__wait_for', target: 'port:3000', timeoutSeconds: 600 })
  await holdFor(w, 10_000)
  expect(JSON.stringify(await pending)).toContain('Still held: port:3000 is still claimed by bbbbbbbb (dev server). Watching it for up to 10 min')

  await holdFor(w, 20_000)
  expect(w.submitted.join(' ')).not.toContain('port:3000')

  w.seedPeer({ common: COMMON, claims: [] })
  await w.clock.advance(5_000)
  expect(w.submitted.join(' ')).toContain('port:3000 was released after 35 s of waiting: go ahead.')
  expect(w.toasts.join(' ')).toContain('port:3000 was released')
})

test('a watch that clears mid-turn arrives with the next tool result instead of a new prompt', async ($, on) => {
  const w = world(on)
  w.seedPeer(PORT_HELD)
  await $.session.start(start)
  const pending = $.tool.call({ tool: 'mcp__peer-sessions__wait_for', target: 'port:3000' })
  await holdFor(w, 10_000)
  await pending

  await $.turn.start({ text: 'carry on with the tests', turnId: 't1' } as never)
  w.seedPeer({ common: COMMON, claims: [] })
  await w.clock.advance(5_000)
  expect(w.submitted.join(' ')).not.toContain('was released')

  const ran = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(contextOf(ran)).toContain('port:3000 was released')
})

test('a watch stops at its timeout and says who still holds it', async ($, on) => {
  const w = world(on)
  w.seedPeer(PORT_HELD)
  await $.session.start(start)
  const pending = $.tool.call({ tool: 'mcp__peer-sessions__wait_for', target: 'port:3000', timeoutSeconds: 30 })
  await holdFor(w, 10_000)
  await pending

  await holdFor(w, 25_000)
  expect(w.submitted.join(' ')).toContain('Stopped watching port:3000')
  expect(w.submitted.join(' ')).toContain('still claimed by bbbbbbbb (dev server)')
})

test('wait_for on a session id returns when that session ends; on a free resource at once', async ($, on) => {
  const w = world(on)
  w.seedPeer()
  await $.session.start(start)

  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__peer-sessions__wait_for', target: 'db:local' }))).toContain('Nobody holds db:local')

  const pending = $.tool.call({ tool: 'mcp__peer-sessions__wait_for', target: 'bbbbbbbb', timeoutSeconds: 60 })
  await w.clock.advance(5_000)
  w.seedPeer({ ended: true })
  await w.clock.advance(5_000)
  expect(JSON.stringify(await pending)).toContain('Session bbbbbbbb ended after 6 s of waiting')
})

test('the person can pin, unpin and read history from /peer-sessions', async ($, on) => {
  const w = world(on)
  on('command.run', () => ({ text: 'engine' }))
  await $.session.start(start)
  const run = (args: string) => $.command.run({ command: 'peer-sessions', args, origin: { kind: 'composer' } } as never)

  expect((await run('pin prod deploy freeze until Friday')).text).toContain('Pinned')
  expect(w.ownRecord().notes[0].text).toBe('prod deploy freeze until Friday')
  expect((await run('history')).text).toContain('prod deploy freeze until Friday')
  expect((await run('unpin all')).text).toContain('Unpinned every note')
})

test('durations read naturally', () => {
  expect(durationText(4_000)).toBe('4 s')
  expect(durationText(150_000)).toBe('3 min')
  expect(durationText(3 * 3_600_000)).toBe('3 h')
})

const TASK = 'mcp__peer-sessions__task'
const board = (tasks: { id: string; text: string }[], now: number) =>
  tasks.map(t => ({ ...t, goal: 'ship invoices v2', at: now, until: now + 7 * 24 * HOUR, scope: COMMON }))

test('a session adds tasks, a peer sees them on its first prompt, takes one, and the author hears the result', async ($, on) => {
  const w = world(on)
  await w.clock.set(10 * 24 * HOUR)
  const now = w.clock.now()
  seedOther(w, 'eeeeeeee-live', { intent: 'coordinate the invoices v2 work', tasks: board([{ id: 'tpar1', text: 'write the parser' }, { id: 'tren2', text: 'write the renderer' }], now) })
  await $.session.start(start)

  const brief = (await $.prompt.submit(typed('help finish invoices v2 where you can'))).context?.join(' ') ?? ''
  expect(brief).toContain('Shared task board for this repository')
  expect(brief).toContain('tpar1 [open] write the parser')

  const took = JSON.stringify(await $.tool.call({ tool: TASK, action: 'take' }))
  expect(took).toContain('You took tpar1')
  expect(w.ownRecord().takes.map((t: { task: string }) => t.task)).toEqual(['tpar1'])

  const done = JSON.stringify(await $.tool.call({ tool: TASK, action: 'done', id: 'tpar1', result: 'parser in src/parse.py, tests green' }))
  expect(done).toContain('Recorded tpar1 as done')
  expect(done).toContain('Told eeeeeeee')
  const outbox = w.ownRecord().outbox.map((m: { to: string; text: string }) => `${m.to}: ${m.text}`).join(' ')
  expect(outbox).toContain('eeeeeeee-live: [task board] tpar1 done by aaaaaaaa: parser in src/parse.py, tests green')

  const listed = JSON.stringify(await $.tool.call({ tool: TASK, action: 'list' }))
  expect(listed).toContain('tpar1 [done] write the parser')
  expect(listed).toContain('result (you')
  expect(listed).toContain('tren2 [open] write the renderer')
})

test('two sessions cannot hold one task: the earlier take wins and the loser is told', async ($, on) => {
  const w = world(on)
  await w.clock.set(10 * 24 * HOUR)
  const now = w.clock.now()
  seedOther(w, 'eeeeeeee-live', {
    tasks: board([{ id: 'tpar1', text: 'write the parser' }, { id: 'tren2', text: 'write the renderer' }], now),
    takes: [{ task: 'tpar1', at: now - 1000 }],
  })
  await $.session.start(start)
  await $.prompt.submit(typed('help finish invoices v2 where you can'))

  const refused = JSON.stringify(await $.tool.call({ tool: TASK, action: 'take', id: 'tpar1' }))
  expect(refused).toContain('tpar1 is taken by eeeeeeee')
  expect(w.ownRecord().takes ?? []).toEqual([])

  // The peer stamped tren2 earlier than this session but its file landed later: this session must find out.
  expect(JSON.stringify(await $.tool.call({ tool: TASK, action: 'take', id: 'tren2' }))).toContain('You took tren2')
  seedOther(w, 'eeeeeeee-live', {
    tasks: board([{ id: 'tpar1', text: 'write the parser' }, { id: 'tren2', text: 'write the renderer' }], now),
    takes: [{ task: 'tpar1', at: now - 1000 }, { task: 'tren2', at: now - 500 }],
  })
  await w.clock.advance(61_000)
  const next = (await $.prompt.submit(typed('keep going on the renderer work please'))).context?.join(' ') ?? ''
  expect(next).toContain('You lost tren2 to eeeeeeee')
  expect(w.ownRecord().takes ?? []).toEqual([])
})

test('a take by a session that ended unfinished is released; a finished task stays done', async ($, on) => {
  const w = world(on)
  await w.clock.set(10 * 24 * HOUR)
  const now = w.clock.now()
  seedOther(w, 'cccccccc-ended', {
    ended: true,
    tasks: board([{ id: 'tpar1', text: 'write the parser' }, { id: 'tren2', text: 'write the renderer' }], now),
    takes: [{ task: 'tpar1', at: now - HOUR }, { task: 'tren2', at: now - HOUR }],
    finished: [{ task: 'tren2', at: now - 30 * 60_000, result: 'renderer merged in 4a1f' }],
  })
  await $.session.start(start)

  const listed = JSON.stringify(await $.tool.call({ tool: TASK, action: 'list' }))
  expect(listed).toContain('tpar1 [open] write the parser')
  expect(listed).toContain('tren2 [done] write the renderer')
  expect(listed).toContain('renderer merged in 4a1f')
  expect(JSON.stringify(await $.tool.call({ tool: TASK, action: 'take', id: 'tpar1' }))).toContain('You took tpar1')
  expect(JSON.stringify(await $.tool.call({ tool: TASK, action: 'done', id: 'tpar1', result: '' }))).toContain('result is empty')
})

test('tasks from another repository and expired tasks never show; add validates input', async ($, on) => {
  const w = world(on)
  await w.clock.set(10 * 24 * HOUR)
  const now = w.clock.now()
  seedOther(w, 'cccccccc-ended', {
    ended: true,
    tasks: [
      { id: 'telse1', goal: '', text: 'in another repo', at: now, until: now + HOUR, scope: 'c:/work/other/.git' },
      { id: 'told2', goal: '', text: 'expired', at: now - 9 * 24 * HOUR, until: now - 2 * 24 * HOUR, scope: COMMON },
    ],
  })
  await $.session.start(start)
  expect(JSON.stringify(await $.tool.call({ tool: TASK, action: 'list' }))).toContain('The task board is empty')
  expect(JSON.stringify(await $.tool.call({ tool: TASK, action: 'add', items: ['   '] }))).toContain('Nothing added')
  const added = JSON.stringify(await $.tool.call({ tool: TASK, action: 'add', goal: 'ship v2', items: ['a', 'b', 'c'] }))
  expect(added).toContain('Added 3 task(s) under')
  expect(w.ownRecord().tasks).toHaveLength(3)
  expect(JSON.stringify(await $.tool.call({ tool: TASK, action: 'take', id: 'zzz' }))).toContain('no task on this board starts with zzz')
})

test('the person can add, list, take and finish tasks from /peer-sessions', async ($, on) => {
  const w = world(on)
  await $.session.start(start)
  const run = (args: string) => $.command.run({ command: 'peer-sessions', args })
  expect((await run('task write the migration script')).text).toContain('Added 1 task(s)')
  const id = w.ownRecord().tasks[0].id
  expect((await run('tasks')).text).toContain(`${id} [open] write the migration script`)
  expect((await run('take')).text).toContain(`You took ${id}`)
  expect((await run(`done ${id} migrated 3 tables`)).text).toContain(`Recorded ${id} as done`)
})

test('a record too big for readers is written without its oldest edits, and still names the task board', () => {
  const touched = Object.fromEntries(Array.from({ length: MAX_TOUCHED }, (_, n) => [`c:/work/app/${'deep/'.repeat(80)}${n}.py`, n]))
  const record: SessionRecord = { ...newRecord('aaaaaaaa', 'C:/work/app', 1), touched, tasks: [{ id: 't1', goal: '', text: 'keep me', at: 1, until: 2, scope: 's' }] }
  expect(JSON.stringify(record).length).toBeGreaterThan(MAX_RECORD_BYTES)
  const text = recordText(record)
  expect(text.length).toBeLessThanOrEqual(MAX_RECORD_BYTES)
  const read = parseRecord(text)
  expect(read?.tasks?.[0]?.text).toBe('keep me')
  expect(Object.values(read?.touched ?? {})).toContain(MAX_TOUCHED - 1)
  expect(Object.values(read?.touched ?? {})).not.toContain(0)
})

test('a finished task stays done after many more finishes, and frees its take', () => {
  let record = takeTask(newRecord('aaaaaaaa', 'C:/work/app', 1), 'first', 1)
  record = finishTask(record, 'first', 'the first result', 1)
  for (let n = 0; n < 300; n += 1) record = finishTask(record, `later${n}`, 'ok', 2)
  expect(record.finished?.[0]?.task).toBe('first')
  expect(record.takes).toEqual([])
})

test('a session with 30 unfinished tasks is refused another, and keeps the first', async ($, on) => {
  const w = world(on)
  await w.clock.set(10 * 24 * HOUR)
  await $.session.start(start)
  const items = Array.from({ length: 10 }, (_, n) => `job ${n}`)
  for (let n = 0; n < 3; n += 1) await $.tool.call({ tool: TASK, action: 'add', items })
  const first = w.ownRecord().tasks[0].id
  expect(JSON.stringify(await $.tool.call({ tool: TASK, action: 'add', items: ['one more'] }))).toContain('more than 30 unfinished tasks')
  expect(w.ownRecord().tasks[0].id).toBe(first)
  await $.tool.call({ tool: TASK, action: 'done', id: first, result: 'done' })
  expect(JSON.stringify(await $.tool.call({ tool: TASK, action: 'add', items: ['one\nmore'] }))).toContain('Added 1 task')
  expect(w.ownRecord().tasks.at(-1).text).toBe('one more')
})

test('a session at every limit, in a script of three bytes a letter, still fits', () => {
  const words = (length: number) => '\u0915'.repeat(length)
  const each = <T,>(count: number, make: (n: number) => T) => Array.from({ length: count }, (_, n) => make(n))
  let record: SessionRecord = {
    ...newRecord('aaaaaaaa', 'C:/work/app', 1),
    tasks: each(30, n => ({ id: `t${n}`, goal: words(80), text: words(300), at: 1, until: 2, scope: 's' })),
    notes: each(10, n => ({ id: `n${n}`, text: words(400), at: 1, until: 2, scope: 's' })),
    claims: each(20, n => ({ resource: `${n}${words(100)}`, note: words(200), at: 1 })),
    outbox: each(5, n => ({ id: `m${n}`, to: 'all', text: words(100), at: 1 })),
  }
  for (let n = 0; n < 100; n += 1) record = finishTask(record, `f${n}`, words(400), 2)
  const text = recordText(record)
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(MAX_RECORD_BYTES)
  const read = parseRecord(text)
  expect(read?.tasks).toHaveLength(30)
  expect(read?.claims).toHaveLength(20)
})
