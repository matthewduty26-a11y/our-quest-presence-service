// Two-client functional test for the presence server.
// Run with the server already up, or this script spawns one:
//   node test-clients.js
// Verifies: join-by-id into the pinned room · names visible · a move
// crosses over · the personal boundary clamps · wave + talk reactions
// cross via state · a leave removes the walker.
const { spawn } = require("child_process");
const { Client } = require("@colyseus/sdk");

const HTTP = "http://localhost:2567";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(label, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? " — " + detail : ""}`);
  if (!cond) failures++;
}

async function pinnedRoomId() {
  const r = await fetch(HTTP + "/room");
  const j = await r.json();
  return j.roomId;
}

async function main() {
  let serverProc = null;
  try {
    const res = await fetch(HTTP + "/health");
    if (!res.ok) throw new Error("not up");
    console.log("[test] server already running");
  } catch {
    console.log("[test] spawning server…");
    serverProc = spawn("node", ["index.js"], { stdio: ["ignore", "pipe", "pipe"] });
    serverProc.stdout.on("data", (d) => process.stdout.write("[server] " + d));
    serverProc.stderr.on("data", (d) => process.stdout.write("[server-err] " + d));
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      await wait(500);
      try { const r = await fetch(HTTP + "/health"); up = r.ok; } catch {}
    }
    if (!up) throw new Error("server did not come up within 20s");
    console.log("[test] server is up");
  }

  const roomId = await pinnedRoomId();
  check("GET /room returns a pinned room id", !!roomId, roomId);

  const clientA = new Client(HTTP);
  const clientB = new Client(HTTP);
  const roomA = await clientA.joinById(roomId, { name: "WalkerA", skin: 0xE3AE84, top: 0xF0568C, bottom: 0x38188C, hair: 0x6B4A3A });
  const roomB = await clientB.joinById(roomId, { name: "WalkerB", group: "proof-group" });
  check("both clients landed in the SAME room", roomA.roomId === roomB.roomId && roomA.roomId === roomId,
    `A=${roomA.roomId} B=${roomB.roomId}`);
  await wait(600);

  const seenBy = (room) => {
    const out = {};
    room.state.walkers.forEach((w, id) => { out[id] = { name: w.name, group: w.group, x: w.x, z: w.z, rotY: w.rotY, anim: w.anim, top: w.top, reactKind: w.reactKind, reactText: w.reactText, reactSeq: w.reactSeq, boundaryHit: w.boundaryHit }; });
    return out;
  };

  let view = seenBy(roomB);
  check("B sees both walkers", Object.keys(view).length === 2, Object.values(view).map(v => v.name).join(", "));
  check("B sees A's name", view[roomA.sessionId] && view[roomA.sessionId].name === "WalkerA");
  check("B sees A's figure colours", view[roomA.sessionId] && view[roomA.sessionId].top === 0xF0568C,
    view[roomA.sessionId] ? "top=#" + view[roomA.sessionId].top.toString(16) : "A missing");
  check("B sees its own group on A? (A has none) / B's group stored", view[roomB.sessionId] && view[roomB.sessionId].group === "proof-group");

  // Move A; B must receive the update (with anim state).
  roomA.send("move", { x: 5, z: 30, y: 0.09, rotY: 1.57, anim: 1 });
  await wait(600);
  view = seenBy(roomB);
  const aPos = view[roomA.sessionId];
  check("B receives A's move", aPos && Math.abs(aPos.x - 5) < 0.001 && Math.abs(aPos.z - 30) < 0.001,
    aPos ? `A at (${aPos.x}, ${aPos.z}) rotY=${aPos.rotY} anim=${aPos.anim}` : "A missing");

  // Boundary: B tries to walk straight onto A's spot; server clamps to ~0.8 m.
  roomB.send("move", { x: 5, z: 30, y: 0, rotY: 0, anim: 1 });
  await wait(600);
  view = seenBy(roomB);
  const bPos = view[roomB.sessionId];
  const dist = Math.hypot(bPos.x - aPos.x, bPos.z - aPos.z);
  check("boundary clamps too-close move to ~0.8 m", dist >= 0.79 && dist <= 0.85, `B stopped ${dist.toFixed(3)} m from A`);
  const aViewOfB = seenBy(roomA)[roomB.sessionId];
  check("A sees B's boundaryHit flag", aViewOfB && aViewOfB.boundaryHit === true);

  // Reactions cross via state: wave, then talk with text.
  const seqBefore = seenBy(roomB)[roomA.sessionId].reactSeq;
  roomA.send("react", { kind: "wave" });
  await wait(500);
  let aInB = seenBy(roomB)[roomA.sessionId];
  check("B sees A's wave reaction", aInB.reactKind === "wave" && aInB.reactSeq === seqBefore + 1,
    `kind=${aInB.reactKind} seq=${aInB.reactSeq}`);
  roomA.send("react", { kind: "talk", text: "Hi from WalkerA!" });
  await wait(500);
  aInB = seenBy(roomB)[roomA.sessionId];
  check("B sees A's talk bubble text", aInB.reactKind === "talk" && aInB.reactText === "Hi from WalkerA!",
    `text="${aInB.reactText}"`);

  // Leave: A disconnects; B must stop seeing A.
  await roomA.leave();
  await wait(600);
  view = seenBy(roomB);
  check("B no longer sees A after leave", !view[roomA.sessionId] && Object.keys(view).length === 1,
    `${Object.keys(view).length} walker(s) remain`);
  await roomB.leave();

  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  if (serverProc) serverProc.kill();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("[test] ERROR", e); process.exit(2); });
