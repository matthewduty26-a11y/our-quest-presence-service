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

const http = require("http");
const express = require("express");
const { Server, Room, matchMaker } = require("colyseus");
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
}));
app.get("/room", (_req, res) => {
  if (!pinnedRoom) { res.status(503).json({ ok: false, error: "town room not ready" }); return; }
  res.json({ ok: true, roomId: pinnedRoom.roomId });
});

const httpServer = http.createServer(app);
const gameServer = new Server({ server: httpServer });
gameServer.define("town", TownRoom);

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
