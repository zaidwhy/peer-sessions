# relay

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
node relay/server.ts                 # PORT=8787, rooms stored in ./relay-data (override with RELAY_DATA)
node --test relay/roundtrip.ts       # 7 tests against a real server on a free port
```

Make a room key: `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`. The server is plain HTTP; put it behind HTTPS (a reverse proxy, a tunnel such as `cloudflared tunnel --url http://localhost:8787`, or any host that terminates TLS) before connecting anything from the web.

## Connect

- **Claude Code** (terminal or web): `claude mcp add --transport http peers https://<host>/r/<room-key>/mcp`. For Claude Code on the web, put the same server in the repository's `.mcp.json` and allow the host in the environment's network egress list.
- **claude.ai chat**: Settings, Connectors, add a custom connector, paste the URL. Then start the chat with "join the peers room as <name>".

The server answers `initialize`, `ping`, `tools/list` and `tools/call` over POST with JSON replies. It does not stream and does not use OAuth.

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

- Caps: 64 KB per request, 50 sessions and 200 messages per room, 200 rooms per server, 10 tasks per `add`.
- State is one JSON file per room, written through a temp file and renamed, so a crash never leaves half a room.
- A session's identity is the `Mcp-Session-Id` header the server issues at `initialize`. A client that reconnects gets a new identity and joins again.
- **Verified:** the protocol round trip, the board, messages, claims, expiry, restart survival and the input caps, in `relay/roundtrip.ts`, and a `curl` round trip against the running server.
- **Not verified:** a real claude.ai connector or Claude Code on the web talking to a deployed copy. Whether claude.ai accepts an authless connector URL with the key in the path, and whether Claude Code on the web's sandbox can reach your host, should be checked on first connect. Nothing here is deployed.
