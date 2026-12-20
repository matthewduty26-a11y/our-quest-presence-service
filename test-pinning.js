// PINNING PROOF — the Dec 14 prototype's defect, tested head-on.
// The prototype capped its room at 24 clients, so join #25 silently
// created a SECOND room and the town split. This test joins 30 clients
// (past the old cap) by the pinned id and verifies:
//   · every client is in the SAME room (identical roomId),
//   · every client sees all 30 walkers in state,
//   · GET /health reports 30 walkers in the one room,
//   · a stray joinOrCreate("town") does NOT produce a living second
//     room (it is refused/disconnected; the pinned room is untouched).
// Run with the server already up, or this script spawns one:
//   node test-pinning.js
const { spawn } = require("child_process");
const { Client } = require("@colyseus/sdk");

const HTTP = "http://localhost:2567";
const N = 30;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(label, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? " — " + detail : ""}`);
  if (!cond) failures++;
}

async function main() {
  let serverProc = null;
  try {
    const res = await fetch(HTTP + "/health");
    if (!res.ok) throw new Error("not up");
    console.log("[pinning] server already running");
  } catch {
    console.log("[pinning] spawning server…");
    serverProc = spawn("node", ["index.js"], { stdio: ["ignore", "pipe", "pipe"] });
    serverProc.stdout.on("data", (d) => process.stdout.write("[server] " + d));
    serverProc.stderr.on("data", (d) => process.stdout.write("[server-err] " + d));
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      await wait(500);
      try { const r = await fetch(HTTP + "/health"); up = r.ok; } catch {}
    }
    if (!up) throw new Error("server did not come up within 20s");
  }

  const roomId = (await (await fetch(HTTP + "/room")).json()).roomId;
  console.log(`[pinning] pinned room: ${roomId}`);

  const clients = [], rooms = [];
  for (let i = 0; i < N; i++) {
    const c = new Client(HTTP);
    const r = await c.joinById(roomId, { name: "Pin" + i });
    clients.push(c); rooms.push(r);
  }
  await wait(1200);

  const ids = new Set(rooms.map((r) => r.roomId));
  check(`all ${N} clients share ONE roomId`, ids.size === 1 && ids.has(roomId), [...ids].join(","));
  const counts = rooms.map((r) => { let n = 0; r.state.walkers.forEach(() => n++); return n; });
  check(`every client sees all ${N} walkers`, counts.every((n) => n === N),
    `min=${Math.min(...counts)} max=${Math.max(...counts)}`);
  const health = await (await fetch(HTTP + "/health")).json();
  check("/health reports the one room with all walkers", health.roomId === roomId && health.walkers === N,
    JSON.stringify(health));

  // Stray matchmaking attempt: must not yield a living second room.
  let strayOutcome = "no-room";
  try {
    const strayClient = new Client(HTTP);
    const stray = await strayClient.joinOrCreate("town", { name: "Stray" });
    // Give a wrongly-created room a moment to (not) live.
    await wait(800);
    let strayWalkers = -1;
    try { let n = 0; stray.state.walkers.forEach(() => n++); strayWalkers = n; } catch (e) {}
    const h2 = await (await fetch(HTTP + "/health")).json();
    strayOutcome = `joined room=${stray.roomId} walkersThere=${strayWalkers} healthStill=${h2.walkers}@${h2.roomId === roomId ? "pinned" : "OTHER"}`;
    if (stray.roomId !== roomId && strayWalkers > 0 && h2.roomId !== stray.roomId) {
      // A second living room with the stray inside it = the old defect.
      check("stray joinOrCreate created NO living second room", false, strayOutcome);
    } else {
      check("stray joinOrCreate created NO living second room", true, strayOutcome);
    }
    try { await stray.leave(); } catch (e) {}
  } catch (e) {
    check("stray joinOrCreate created NO living second room", true, "join refused: " + (e && e.message ? e.message.slice(0, 80) : e));
  }

  for (const r of rooms) { try { await r.leave(); } catch (e) {} }
  await wait(600);
  const healthAfter = await (await fetch(HTTP + "/health")).json();
  check("room survives empty (autoDispose off), ready for the next visitor",
    healthAfter.roomId === roomId && healthAfter.walkers === 0, JSON.stringify(healthAfter));

  console.log(failures === 0 ? "\nPINNING PROOF PASSED" : `\n${failures} CHECK(S) FAILED`);
  if (serverProc) serverProc.kill();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("[pinning] ERROR", e); process.exit(2); });
