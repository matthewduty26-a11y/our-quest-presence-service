# Our Quest — Presence Server

One Colyseus "town" room, pinned: real visitors to the Quest Center inside
town see each other walking, with their character names over their figures
and wave / dance / talk reactions.

**Deploy target (Matthew's approval, 2026-12-20):** a NEW Render Web Service
named `our-quest-presence`, Starter plan (~$7/mo, always-on), from this repo —
see `render.yaml`. Public URL once created:
`https://our-quest-presence.onrender.com` (clients connect over `wss://`).
This service is separate from the activity service and never touches its data.
The server holds **no persistent data**: a restart drops connected walkers,
who rejoin the fresh pinned room automatically.

## Run it

```
npm install
node index.js            # or: npm start
```

- Listens on `PORT` (env, default **2567**) — WebSocket + HTTP on one port.
  Render sets `PORT` itself; the server reads it.
- Node ≥ 18. Dependencies in `package.json` (`colyseus` 0.17,
  `@colyseus/schema`, `@colyseus/sdk`, `express`).

## How a client joins (join by id — never create)

1. `GET /room` → `{ ok: true, roomId: "<pinned id>" }`
2. Colyseus client → `joinById(roomId, { name, group?, skin, top, bottom, hair })`
   (colours are hex numbers from the visitor's own `oqAvatarV1` figure).
3. If `joinById` fails (the server restarted and pinned a fresh room),
   re-fetch `/room` once and retry — the town client does this itself.

`GET /health` → `{ ok, room: "town", roomId, walkers }` for monitoring
(also the Render health-check path).

## Why there can never be a second room

The Dec 14 prototype used `joinOrCreate` with `maxClients = 24`: visitor
#25 silently spawned a second room and split the town. Fixed three ways:

1. The server creates the room itself at boot (`matchMaker.createRoom`)
   and publishes its id at `/room`; clients only ever join by id.
2. `autoDispose = false` — the pinned room survives empty, so its id
   stays valid for the whole life of the process.
3. A singleton guard in `onCreate` disconnects any second `TownRoom`
   instance immediately. When the room is full (200), joins are refused —
   still one room, never a spill-over.

Proof: `node test-pinning.js` joins 30 clients (past the old cap) — all
share one roomId, all see all 30 walkers. `node test-clients.js` covers
names, movement, the personal boundary, reactions and leave.

## Protocol

State per walker (`walkers` map, keyed by session id), synced at 20 Hz:

| field | meaning |
|---|---|
| `name` | character name (≤32 chars) |
| `group` | friend-group code (≤24 chars, "" = none) — six-way groups |
| `x, y, z, rotY` | position + facing |
| `anim` | 0 idle · 1 walk · 2 hurry |
| `skin, top, bottom, hair` | figure colours (hex) |
| `reactKind, reactText, reactSeq, reactTs` | last reaction: `wave` / `dance` / `talk` (+ bubble text) |
| `boundaryHit` | true when the server clamped this walker's last move |

Client → server messages:

- `move` `{ x, z, y?, rotY?, anim? }` — validated, town-bounds clamped,
  rate-limited (40/s), and **personal-boundary clamped**: no move may end
  closer than 0.8 m to another walker (Matthew's ruling, ON by default).
- `react` `{ kind: "wave" | "dance" | "talk", text? }` — talk text is
  cleaned and capped at 80 chars; stored in state with an incrementing
  `reactSeq`, so every client renders it, not just those listening at
  the right moment.

SIGTERM/SIGINT shut down gracefully (Render sends SIGTERM on deploy/restart).
