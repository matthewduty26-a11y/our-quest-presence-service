// Our Quest — Presence server (STAGED LOCALLY 2026-12-16 — NOT deployed)
// =====================================================================
// ONE pinned Colyseus "town" room: real visitors see each other walking
// in the Quest Center inside town, with character names over their
// figures and wave / dance / talk reactions.
//
// THE PINNING FIX (the Dec 14 prototype's defect): the prototype used
// joinOrCreate with maxClients = 24, so the 25th visitor silently
// spawned a SECOND room and the town split in two. This server makes a
// second room impossible three ways:
//   1. The room is created ONCE at boot by the server itself
//      (matchMaker.createRoom) and its roomId is published at GET /room.
//      Clients join BY ID only — they never ask matchmaking to create.
//   2. TownRoom.autoDispose = false — the room never dies when empty,
//      so the pinned id stays valid for the life of the process.
//   3. A singleton guard in onCreate: if any second TownRoom instance
//      is ever created anyway (e.g. a stray joinOrCreate), it
//      disconnects itself immediately and can hold no clients.
// When the room is full (MAX_WALKERS), further joins are refused with
// a clear code — still one room, never a spill-over room.
//
// Settled rules carried from the prototype / Matthew's rulings:
//   - Personal boundary ON: no walker may end a move closer than
//     BOUNDARY_M metres to another walker (clamped server-side).
//   - Walkers carry their character name; friends share a group code
//     (six-way groups — the group string rides in state, name tags of
//     group-mates get the gold marker client-side).
//   - Reactions are STATE, not fire-and-forget: reactKind / reactText /
//     reactSeq on the walker, so every client (including one whose
//     tab just woke) renders the wave / dance / talk bubble reliably.
//   - Presence figures are REAL visitors only. This server has no
//     connection to stats counting and invents nobody.
//
// Run:  node index.js        (PORT env, default 2567)
// =====================================================================
//
// SIX-WAY CALL SIGNALING (added 2026-12-21, Matthew's order — "six-way
// video... find out and put it live if you can"):
//   A second room type, "call", is the WebRTC signaling post office for
//   Lantern Call's real six-way video. It carries NO media and keeps NO
//   state beyond who is in which call right now:
//     - Clients joinOrCreate("call", { code, name }). Rooms are grouped
//       by the call code (filterBy) — everybody who enters the same code
//       lands in the same call, up to MAX_CALLERS (6). A 7th join is
//       refused by matchmaking; the client says the call is full.
//     - The room broadcasts a "roster" ({peers:[{id,name}]}) on every
//       join/leave, so each phone knows exactly who to connect to.
//     - A client sends "signal" { to, data:{type:"offer"|"answer"|"ice",
//       ... } and the room relays it ONLY to that one peer, stamped with
//       the sender's sessionId. Offers/answers/ICE then set up direct
//       peer-to-peer media between the phones (public STUN, no TURN —
//       some strict networks cannot connect direct; the client says so
//       honestly instead of pretending).
//   Call rooms auto-dispose when empty. Nothing is recorded, nobody is
//   invented: a call exists only while real people are in it.
// =====================================================================

const http = require("http");
const express = require("express");
const { Server, Room, matchMaker } = require("colyseus");
const { WebSocketTransport } = require("@colyseus/ws-transport");
const { Schema, MapSchema, defineTypes } = require("@colyseus/schema");

const PORT = process.env.PORT || 2567;
const MAX_WALKERS = 200;        // one town, one room — cap is a full-town cap
const BOUNDARY_M = 0.8;         // personal boundary, ON (Matthew's ruling)
const PATCH_MS = 50;            // state sync rate: 20 Hz
const MOVE_MSG_PER_SEC = 40;    // per-client move rate limit (clients send ~15 Hz)
const TOWN_BOUNDS = { x: 45, zMin: -120, zMax: 48, yMax: 60 };

class Walker extends Schema {}
defineTypes(Walker, {
  name: "string",
  group: "string",
  x: "number",
  z: "number",
  y: "number",
  rotY: "number",
  anim: "number",        // 0 idle · 1 walk · 2 hurry
  skin: "number",        // figure colours (hex) from the walker's oqAvatarV1
  top: "number",
  bottom: "number",
  hair: "number",
  reactKind: "string",   // "" | "wave" | "dance" | "talk"
  reactText: "string",   // talk bubble text ("" otherwise)
  reactSeq: "number",    // increments on every reaction
  reactTs: "number",     // server ms timestamp of the last reaction
  boundaryHit: "boolean",
});

class TownState extends Schema {
  constructor() {
    super();
    this.walkers = new MapSchema();
  }
}
defineTypes(TownState, { walkers: { map: Walker } });

let pinnedRoom = null; // the ONE town room instance (singleton guard)

class TownRoom extends Room {
  onCreate() {
    if (pinnedRoom && pinnedRoom !== this) {
      // A second room must never live. Refuse and tear down at once.
      console.error(`[town] REFUSING second room instance ${this.roomId} — the town is one room (${pinnedRoom.roomId})`);
      this._duplicate = true;
      setTimeout(() => { try { this.disconnect(); } catch (e) {} }, 0);
      return;
    }
    pinnedRoom = this;
    this.autoDispose = false; // the pinned room never dies when empty
    this.maxClients = MAX_WALKERS;
    this.setPatchRate(PATCH_MS);
    this.setState(new TownState());
    this._moveWindows = new Map(); // sessionId -> { t, n } rate-limit windows

    this.onMessage("move", (client, msg) => {
      const w = this.state.walkers.get(client.sessionId);
      if (!w || !msg) return;
      // Rate limit: drop floods, never punish a normal ~15 Hz sender.
      const now = Date.now();
      let win = this._moveWindows.get(client.sessionId);
      if (!win || now - win.t >= 1000) { win = { t: now, n: 0 }; this._moveWindows.set(client.sessionId, win); }
      if (++win.n > MOVE_MSG_PER_SEC) return;

      let nx = Number(msg.x), nz = Number(msg.z);
      if (!Number.isFinite(nx) || !Number.isFinite(nz)) return;
      const ny = Number.isFinite(Number(msg.y)) ? Number(msg.y) : w.y;
      const nr = Number.isFinite(Number(msg.rotY)) ? Number(msg.rotY) : w.rotY;
      const na = (msg.anim === 1 || msg.anim === 2) ? msg.anim : 0;

      // Town bounds: a walker can never be reported outside the town.
      nx = Math.max(-TOWN_BOUNDS.x, Math.min(TOWN_BOUNDS.x, nx));
      nz = Math.max(TOWN_BOUNDS.zMin, Math.min(TOWN_BOUNDS.zMax, nz));
      const cy = Math.max(0, Math.min(TOWN_BOUNDS.yMax, ny));

      // Personal boundary: clamp against every other walker.
      let hit = false;
      this.state.walkers.forEach((other, id) => {
        if (id === client.sessionId) return;
        const dx = nx - other.x, dz = nz - other.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < BOUNDARY_M * BOUNDARY_M) {
          hit = true;
          const d = Math.sqrt(d2);
          let ux, uz;
          if (d > 0.01) {
            ux = dx / d; uz = dz / d;
          } else {
            // Exactly on top of the other walker: fall back to the
            // direction from the other walker to the mover's old spot,
            // NORMALIZED (the prototype's fix — an unnormalized draft
            // landed the mover ~8.5 m away instead of 0.8 m).
            let fx = w.x - other.x, fz = w.z - other.z;
            const fl = Math.hypot(fx, fz);
            if (fl < 0.01) { fx = 1; fz = 0; } else { fx /= fl; fz /= fl; }
            ux = fx; uz = fz;
          }
          nx = other.x + ux * BOUNDARY_M;
          nz = other.z + uz * BOUNDARY_M;
        }
      });

      w.x = nx; w.z = nz; w.y = cy; w.rotY = nr; w.anim = na; w.boundaryHit = hit;
    });

    this.onMessage("react", (client, msg) => {
      const w = this.state.walkers.get(client.sessionId);
      if (!w || !msg) return;
      const kind = (msg.kind === "wave" || msg.kind === "dance" || msg.kind === "talk") ? msg.kind : null;
      if (!kind) return;
      let text = "";
      if (kind === "talk" && typeof msg.text === "string") {
        text = msg.text.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, 80);
        if (!text) return; // an empty talk bubble is no reaction
      }
      w.reactKind = kind;
      w.reactText = text;
      w.reactSeq = (w.reactSeq || 0) + 1;
      w.reactTs = Date.now();
    });

    console.log(`[town] pinned room created: ${this.roomId}`);
  }

  onJoin(client, options) {
    if (this._duplicate) throw new Error("duplicate room — join the pinned town room by id");
    const w = new Walker();
    w.name = (options && typeof options.name === "string" && options.name.trim())
      ? options.name.trim().slice(0, 32) : "Walker";
    w.group = (options && typeof options.group === "string")
      ? options.group.trim().slice(0, 24) : "";
    const hex = (v, dflt) => (Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 0xFFFFFF) ? Number(v) : dflt;
    w.skin = hex(options && options.skin, 0xC89878);
    w.top = hex(options && options.top, 0x5A4BD6);
    w.bottom = hex(options && options.bottom, 0x3A3F4A);
    w.hair = hex(options && options.hair, 0x2E2018);
    // Spawn near the plaza, spread by current count so walkers don't stack.
    const n = this.state.walkers.size;
    w.x = (n % 6) * 1.5; w.z = 20 + Math.floor(n / 6) * 1.5; w.y = 0; w.rotY = 0;
    w.anim = 0; w.reactKind = ""; w.reactText = ""; w.reactSeq = 0; w.reactTs = 0;
    w.boundaryHit = false;
    this.state.walkers.set(client.sessionId, w);
    console.log(`[town] join ${client.sessionId} "${w.name}"${w.group ? " [" + w.group + "]" : ""} at (${w.x}, ${w.z}) — ${this.state.walkers.size} in town`);
  }

  onLeave(client) {
    const w = this.state.walkers.get(client.sessionId);
    this.state.walkers.delete(client.sessionId);
    this._moveWindows.delete(client.sessionId);
    console.log(`[town] leave ${client.sessionId} "${w ? w.name : "?"}" — ${this.state.walkers.size} in town`);
  }

  onDispose() {
    if (pinnedRoom === this) pinnedRoom = null;
    console.log(`[town] room ${this.roomId} disposed`);
  }
}

/* ---------------- Six-way call signaling room ---------------- */
const MAX_CALLERS = 6;          // six-way means six — the 7th join is refused
const SIGNAL_MAX_CHARS = 65536; // one SDP blob is a few KB; this is generous
const SIGNAL_TYPES = { offer: 1, answer: 1, ice: 1 };
let liveCallRooms = 0;

function callCode(v) {
  return (typeof v === "string" ? v : "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24);
}
function callName(v) {
  return (typeof v === "string" && v.trim()) ? v.trim().slice(0, 32) : "Guest";
}

class CallRoom extends Room {
  onCreate(options) {
    this.code = callCode(options && options.code);
    this.maxClients = MAX_CALLERS;
    this.peers = new Map();    // sessionId -> display name
    this._clients = new Map(); // sessionId -> client (signal relay targets)
    this._sigWindows = new Map();
    liveCallRooms++;

    this.onMessage("hello", (client) => {
      // A client asks for the roster again right after it has its
      // message handlers registered (the join broadcast can beat them).
      const peers = [];
      this.peers.forEach((name, id) => peers.push({ id, name }));
      this.send(client, "roster", { peers });
    });

    this.onMessage("signal", (client, msg) => {
      if (!msg || typeof msg.to !== "string" || msg.to === client.sessionId) return;
      const target = this._clients.get(msg.to);
      if (!target) return; // only people in this call can be signaled
      const data = msg.data;
      if (!data || typeof data !== "object" || !SIGNAL_TYPES[data.type]) return;
      let size = 0;
      try { size = JSON.stringify(data).length; } catch (e) { return; }
      if (size > SIGNAL_MAX_CHARS) return;
      // Rate limit: ICE bursts are dozens of messages, never hundreds.
      const now = Date.now();
      let win = this._sigWindows.get(client.sessionId);
      if (!win || now - win.t >= 10000) { win = { t: now, n: 0 }; this._sigWindows.set(client.sessionId, win); }
      if (++win.n > 240) return;
      target.send("signal", { from: client.sessionId, data });
    });

    console.log(`[call] room created (code "${this.code || "(none)"}") id=${this.roomId}`);
  }

  _sendRoster() {
    const peers = [];
    this.peers.forEach((name, id) => peers.push({ id, name }));
    this.broadcast("roster", { peers });
  }

  onJoin(client, options) {
    this._clients.set(client.sessionId, client);
    this.peers.set(client.sessionId, callName(options && options.name));
    this._sendRoster();
    console.log(`[call] join ${client.sessionId} "${this.peers.get(client.sessionId)}" code "${this.code}" — ${this.peers.size} on the call`);
  }

  onLeave(client) {
    const name = this.peers.get(client.sessionId);
    this.peers.delete(client.sessionId);
    this._clients.delete(client.sessionId);
    this._sigWindows.delete(client.sessionId);
    this._sendRoster();
    console.log(`[call] leave ${client.sessionId} "${name || "?"}" code "${this.code}" — ${this.peers.size} on the call`);
  }

  onDispose() {
    liveCallRooms--;
    console.log(`[call] room disposed (code "${this.code}") id=${this.roomId}`);
  }
}

/* ---------------- Ring-a-friend invite lobby (Dec 24, 2026) ----------------
   One shared room (filterBy "scope", every client sends scope "main").
   People sit here under their door display name while the app is open.
   An "invite" {id, to, code} is relayed to the ONE client registered
   under that name (case-insensitive, first match) as "invite"
   {id, from, code}; their "invite-reply" {id, accepted} comes back to
   the inviter as "invite-result" {id, accepted, by}. Nothing is stored;
   a restart just empties the lobby and clients rejoin on their own.
   Names are display names, not verified accounts — first match wins,
   stated plainly in the client (oq-invite.js). */
const INVITE_TTL_MS = 45000;      // a pending invite dies on its own
const INVITE_WINDOW_MS = 60000;   // rate-limit window per client
const INVITE_MAX_PER_WINDOW = 6;  // ringing is for friends, not floods
let liveLobbyClients = 0;

class LobbyRoom extends Room {
  onCreate(options) {
    this.names = new Map();      // sessionId -> display name
    this._clients = new Map();   // sessionId -> client
    this.pending = new Map();    // inviteId -> { fromId, t }
    this._inviteWindows = new Map();
    liveLobbyClients = 0;

    this.onMessage("invite", (client, msg) => {
      if (!msg || typeof msg.to !== "string" || typeof msg.id !== "string") return;
      const code = callCode(msg.code);
      if (!code || !msg.id || msg.id.length > 40) return;
      const now = Date.now();
      let win = this._inviteWindows.get(client.sessionId);
      if (!win || now - win.t >= INVITE_WINDOW_MS) { win = { t: now, n: 0 }; this._inviteWindows.set(client.sessionId, win); }
      if (++win.n > INVITE_MAX_PER_WINDOW) return;
      const want = msg.to.trim().toLowerCase().slice(0, 32);
      let target = null;
      this.names.forEach((name, id) => {
        if (!target && id !== client.sessionId && name.toLowerCase() === want) target = this._clients.get(id) || null;
      });
      if (!target) {
        this.send(client, "invite-result", { id: msg.id, accepted: false, why: "not-in-lobby" });
        return;
      }
      this.pending.set(msg.id, { fromId: client.sessionId, t: now });
      target.send("invite", { id: msg.id, from: this.names.get(client.sessionId) || "Guest", code });
      console.log(`[lobby] invite ${client.sessionId} -> "${want}" (code "${code}")`);
    });

    this.onMessage("invite-reply", (client, msg) => {
      if (!msg || typeof msg.id !== "string") return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      const inviter = this._clients.get(p.fromId);
      if (inviter) inviter.send("invite-result", { id: msg.id, accepted: !!msg.accepted, by: this.names.get(client.sessionId) || "Guest" });
    });

    // Sweep dead invites so the map can't grow without bound.
    this.clock.setInterval(() => {
      const now = Date.now();
      this.pending.forEach((p, id) => { if (now - p.t > INVITE_TTL_MS) this.pending.delete(id); });
    }, 15000);

    console.log(`[lobby] room created id=${this.roomId}`);
  }

  onJoin(client, options) {
    this._clients.set(client.sessionId, client);
    this.names.set(client.sessionId, callName(options && options.name));
    liveLobbyClients = this.names.size;
    console.log(`[lobby] join ${client.sessionId} "${this.names.get(client.sessionId)}" — ${this.names.size} in the lobby`);
  }

  onLeave(client) {
    const name = this.names.get(client.sessionId);
    this.names.delete(client.sessionId);
    this._clients.delete(client.sessionId);
    this._inviteWindows.delete(client.sessionId);
    // Any invite this person sent dies with them.
    this.pending.forEach((p, id) => { if (p.fromId === client.sessionId) this.pending.delete(id); });
    liveLobbyClients = this.names.size;
    console.log(`[lobby] leave ${client.sessionId} "${name || "?"}" — ${this.names.size} in the lobby`);
  }

  onDispose() {
    liveLobbyClients = 0;
    console.log(`[lobby] room disposed id=${this.roomId}`);
  }
}

const app = express();
app.use((_req, res, next) => { // the town page is served from another origin
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  next();
});
app.get("/health", (_req, res) => res.json({
  ok: true,
  room: "town",
  roomId: pinnedRoom ? pinnedRoom.roomId : null,
  walkers: pinnedRoom && pinnedRoom.state ? pinnedRoom.state.walkers.size : 0,
  callRooms: liveCallRooms,
  lobbyClients: liveLobbyClients,
}));
app.get("/room", (_req, res) => {
  if (!pinnedRoom) { res.status(503).json({ ok: false, error: "town room not ready" }); return; }
  res.json({ ok: true, roomId: pinnedRoom.roomId });
});

const httpServer = http.createServer(app);
// maxPayload: Colyseus 0.17's transport defaults to 4 KB per WebSocket
// frame — fine for town walker moves, but a single WebRTC offer (SDP is
// routinely 5–30 KB) would be killed mid-flight ("Max payload size
// exceeded") and the call would drop the moment two phones tried to
// connect. 256 KB gives signaling generous headroom while the CallRoom
// still validates every relayed message at 64 KB.
const gameServer = new Server({
  transport: new WebSocketTransport({ server: httpServer, maxPayload: 256 * 1024 }),
});
gameServer.define("town", TownRoom);
gameServer.define("call", CallRoom).filterBy(["code"]);
gameServer.define("lobby", LobbyRoom).filterBy(["scope"]);

gameServer.listen(PORT).then(async () => {
  // Create THE room up front and pin it — clients join this id only.
  const room = await matchMaker.createRoom("town", {});
  console.log(`[presence] town room pinned at ${room.roomId}`);
  console.log(`[presence] listening on :${PORT} (ws + http) — join via GET /room then joinById`);
});

// Graceful shutdown: hosts (Render etc.) send SIGTERM on deploy/restart.
// Presence holds no persistent data — a restart only drops walkers,
// who rejoin the fresh pinned room automatically.
function shutdown(sig) {
  console.log(`[presence] ${sig} — shutting down`);
  try { gameServer.gracefullyShutdown(true).then(() => process.exit(0)); }
  catch (e) { process.exit(0); }
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
