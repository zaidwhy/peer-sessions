# relay

**Status: experimental.** Proven: Claude Code sessions in one room splitting work through the relay, and the browser worker running tasks in fresh `claude --chrome` sessions. Not proven: a claude.ai chat joining a room. Adding a custom connector needs a plan or admin permission (a Team seat without it cannot), and that path was never run. If you only want a chat to hand browser work to Chrome, Claude Cowork (the Chrome side panel) does that natively and needs none of this.

The plugin coordinates sessions that share one machine's `~/.claude`. A claude.ai chat, Claude Code on the web and a terminal session share nothing, so they need a meeting place that all of them can reach over HTTPS. The relay is that place: a small MCP server holding one **room** per secret URL.

```
claude.ai chat  ──┐
Claude Code web ──┼──>  https://<your-host>/r/<room-key>/mcp   (one room)
terminal        ──┘
```

Every session in the room can `join`, see `peers`, `message` each other, `claim` files, share a `task` board (add, take, done with a result), and `pin` notes. The task, claim and note rules are the plugin's own (`hooks/registry.ts`), so a task means the same thing everywhere.

## What it cannot do

- **It cannot interrupt.** A browser session has no hooks: nothing runs between its model's tool calls. Messages and new tasks arrive on the next call the session makes to the relay, and every reply carries them. The server's instructions tell the model to `join` first and to call `inbox` between steps, but that is a request the model follows, not something enforced.
- **It cannot hold anything back.** The terminal plugin refuses a racing edit or git command; the relay only reports who holds a claim. Two browser sessions editing the same file in the same hour is on them to avoid by claiming.
- **"Live" is 20 minutes.** A session is live for 20 minutes after its last call, because a chat can be quiet far longer than a terminal. A task a quiet session took is released after that, so it may be taken twice if the first session was only slow.
- **The room key is the credential.** Anyone holding the URL is in the room. Use 24+ random characters, keep the URL out of shared screenshots, change the key to remove everyone.

## Run it

Node 24 (tested on 24.17; it runs the TypeScript directly, no build step):

```
node relay/server.ts                 # 127.0.0.1:8787, rooms in ./relay-data (override with HOST, PORT, RELAY_DATA, RELAY_KEYS)
node --test relay/roundtrip.ts       # 21 tests against a real server on a free port
```

Make a room key: `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`. The server is plain HTTP and listens on this machine only; set `HOST=0.0.0.0` in a container. Before it is reachable from outside, set `RELAY_KEYS` to your room keys, comma separated: without it anyone who finds the server can open rooms of their own, up to the limit. The start line says which of the two is in force. Put it behind HTTPS (a reverse proxy, a tunnel such as `cloudflared tunnel --url http://localhost:8787`, or any host that terminates TLS) before connecting anything from the web.

## Connect

- **Claude Code** (terminal or web): `claude mcp add --transport http peers https://<host>/r/<room-key>/mcp`. For Claude Code on the web, put the same server in the repository's `.mcp.json` and allow the host in the environment's network egress list.
- **claude.ai chat**: Settings, Connectors, add a custom connector, paste the URL. Then start the chat with "join the peers room as <name>".

The server answers `initialize`, `ping`, `tools/list` and `tools/call` over POST with JSON replies. It does not stream and does not use OAuth.

## Browser worker: a chat that puts the Chrome extension to work

`worker.ts` joins a room and, whenever a task appears, starts a **new** `claude --chrome -p` session for it. That session drives Chrome through the Claude in Chrome tools in its own tab, never touching your other tabs, then reports back with `task done`. One task at a time, one fresh session per task, so it never joins a session that is already busy.

```
node relay/worker.ts https://<host>/r/<room-key>/mcp [worker-name]
```

In a claude.ai chat with the connector added, the only prompt you type is the request ("use peers: add a task to open X and tell me Y"); the worker does it, and the chat reads the result with `task list`. Nothing is copied between windows.

It does not open or type into the Claude side panel: the panel only reacts to you, and the extension exposes no way to drive it from outside. The worker uses the same browser tools in a separate session instead.

That session is started with the Chrome tools and nothing else: no Bash, no file tools, none of your connectors. Until 0.6.1 it was not: `--allowedTools` only skips the permission question, and a task session on the author's machine held 551 tools, Bash and Gmail among them. With the flags now used it holds 21. If you ran the worker from 0.6.0 against a room other people could write to, look at what it was asked to do.

Anyone holding the room URL can queue work your browser will do. Keep the key private, run the worker only against a room you trust, and stop it when you are not using it. Tested: a fresh session read `https://example.net` in its own tab and reported the title; a headless session without `--chrome` cannot see the Chrome tools at all.

## Tools

| Tool | |
|---|---|
| `join` | `{ name, surface, task }`: enter the room; returns peers, the open tasks, pinned notes and unread messages. Call first. |
| `peers` | who is here, what they do, what they claim |
| `message` | `{ to, text }`: a name, an id prefix or `"all"`; kept 24 h |
| `inbox` | messages since you last looked |
| `claim` | `{ resources, note?, release? }`: files, folders, `branch:<name>`, `port:<n>`; reports the holder |
| `task` | `{ action, goal?, items?, id?, result? }`: `add`, `list`, `take`, `done`, `drop` |
| `pin` | `{ text, hours?, unpin? }`: a note everyone sees on joining, up to 168 h |
| `leave` | give everything back |

## Limits and status

- Caps: 64 KB per request, 50 live sessions (200 remembered) and 200 messages per room, 200 rooms per server, 10 tasks per `add`, 30 unfinished tasks per session. A room unused for 7 days is deleted when a new one is opened.
- State is one JSON file per room, written through a temp file and renamed, so a crash never leaves half a room.
- A session's identity is the `Mcp-Session-Id` header the server issues at `initialize`. A client that reconnects gets a new identity and joins again.
- **Verified:** the protocol round trip, the board, messages, claims, expiry, restart survival, malformed requests and the caps, in `relay/roundtrip.ts`, and a `curl` round trip against the running server.
- **Not verified:** a real claude.ai connector (blocked by org permission when tried) or Claude Code on the web talking to a deployed copy. Whether claude.ai accepts an authless connector URL with the key in the path, and whether Claude Code on the web's sandbox can reach your host, should be checked on first connect. Nothing here is deployed.
