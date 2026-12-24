import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CALL_PREFS, failReason, keyLabel, parsePrefs, peerChanges, pollDelay, rms, SELF_SPEAK_LEVEL, shouldOffer, speaking, usableKey } from "../src/lib/call.ts";
import { CallEngine } from "../src/lib/callEngine.ts";

const member = (username, joinedAt = 1, state = "joined") => ({ username, state, joinedAt });
const flush = () => new Promise((r) => setTimeout(r, 5));

test("one side of each pair offers, whatever the capitals", () => {
  assert.equal(shouldOffer("Ana", "beto"), true);
  assert.equal(shouldOffer("beto", "Ana"), false);
});

test("connections follow who is in the call, and a rejoin rebuilds", () => {
  const current = new Map([["a", 1], ["b", 1]]);
  const { drop, add } = peerChanges(current, [member("a", 2), member("c"), member("d", 0, "ringing")]);
  assert.deepEqual(drop, ["a", "b"]);
  assert.deepEqual(add.map((m) => m.username), ["a", "c"]);
  assert.deepEqual(peerChanges(current, [member("a"), member("b")]), { drop: [], add: [] });
});

test("polling is slow when nothing happens", () => {
  assert.equal(pollDelay("idle", true, false), 30_000);
  assert.equal(pollDelay("idle", true, true), 10_000);
  assert.equal(pollDelay("incoming", true, true), 2_000);
  assert.equal(pollDelay("active", false, true), 2_000);
  assert.equal(pollDelay("active", true, true), 5_000);
});

test("speaking has a short hold, keys and saved choices are checked", () => {
  const a = speaking(0.2, -1e9, 1000);
  assert.equal(a.on, true);
  assert.equal(speaking(0, a.lastLoud, 1200).on, true);
  assert.equal(speaking(0, a.lastLoud, 1400).on, false);
  // A quiet microphone counts as my voice, not as somebody else's.
  assert.equal(speaking(0.015, -1e9, 1000, SELF_SPEAK_LEVEL).on, true);
  assert.equal(speaking(0.015, -1e9, 1000).on, false);
  assert.equal(rms(new Float32Array([0.5, -0.5])), 0.5);
  assert.ok(usableKey("KeyV") && usableKey("F8") && !usableKey("Escape") && !usableKey("Enter") && !usableKey("F13"));
  assert.equal(keyLabel("Digit4"), "4");
  assert.deepEqual(parsePrefs("{bad"), DEFAULT_CALL_PREFS);
  assert.deepEqual(parsePrefs(JSON.stringify({ ptt: true, pttKey: "Escape", volumes: { a: 0.5, b: 7 } })), { ...DEFAULT_CALL_PREFS, ptt: true, volumes: { a: 0.5 } });
  assert.equal(failReason("a=candidate:1 1 udp 1 1.2.3.4 5 typ srflx raddr"), "nat");
  assert.equal(failReason("a=candidate:1 1 udp 1 192.168.0.2 5 typ host "), "no_stun");
});

/** A server with the Worker's rules, small: enough to run two engines against each other. */
function fakeServer() {
  let call = null;
  let nextSignal = 0;
  let signals = [];
  const sent = [];
  const view = (me) => {
    if (!call?.members.has(me)) return { call: null, signals: [] };
    const members = [...call.members].filter(([n]) => n !== me).map(([username, m]) => ({ username, ...m }));
    return {
      call: { id: call.id, state: call.members.get(me).state, from: call.from === me ? "" : call.from, members },
      signals: signals.filter((s) => s.to === me).map(({ id, from, kind, sdp }) => ({ id, from, kind, sdp })),
    };
  };
  const api = (me) => ({
    poll: async (after) => {
      signals = signals.filter((s) => !(s.to === me && s.id <= after));
      return view(me);
    },
    start: async (to) => {
      call = { id: 1, from: me, members: new Map([[me, { state: "joined", joinedAt: 1 }], [to, { state: "ringing", joinedAt: 0 }]]) };
      return 1;
    },
    accept: async () => void call.members.set(me, { state: "joined", joinedAt: 2 }),
    leave: async () => {
      call?.members.delete(me);
      if (call && call.members.size < 2) call = null;
    },
    signal: async (_id, to, kind, sdp) => {
      sent.push(`${me}>${to}:${kind}`);
      signals.push({ id: ++nextSignal, from: me, to, kind, sdp });
    },
  });
  return { api, sent, end: () => (call = null) };
}

function side(name, server, opts = {}) {
  const track = { enabled: true, stopped: false, stop() { this.stopped = true; } };
  const stream = { getAudioTracks: () => [track] };
  const out = { track, peers: [], notices: [], heard: new Map(), clock: 0 };
  class Peer {
    connectionState = "new";
    iceGatheringState = "complete";
    localDescription = null;
    remoteDescription = null;
    listeners = {};
    sent = [];
    channel = { readyState: "open", send: (d) => this.sent.push(d), onopen: null, onmessage: null };
    addTrack() { return { replaceTrack: async () => undefined }; }
    createDataChannel() { return this.channel; }
    async createOffer() { return { type: "offer", sdp: `v=0 offer ${name}` }; }
    async createAnswer() { return { type: "answer", sdp: `v=0 answer ${name}` }; }
    async setLocalDescription(d) { this.localDescription = d; }
    async setRemoteDescription(d) { this.remoteDescription = d; }
    addEventListener(t, cb) { (this.listeners[t] ??= []).push(cb); }
    removeEventListener() {}
    close() { this.closed = true; }
    emit(state) { this.connectionState = state; for (const cb of this.listeners.connectionstatechange ?? []) cb(); }
  }
  out.engine = new CallEngine({
    api: server.api(name),
    me: () => name,
    createPeer: () => { const p = new Peer(); out.peers.push(p); return p; },
    getMic: opts.getMic ?? (async () => stream),
    remote: (u, s) => out.heard.set(u, s),
    local: () => undefined,
    notice: (n) => out.notices.push(n),
    changed: () => undefined,
    now: () => out.clock,
  });
  return out;
}

test("ring, accept, one offer and one answer, mute and hang up", async () => {
  const server = fakeServer();
  const ana = side("ana", server);
  const beto = side("beto", server);
  await ana.engine.start("beto");
  assert.equal(ana.engine.snapshot.phase, "outgoing");
  await beto.engine.tick();
  assert.equal(beto.engine.snapshot.phase, "incoming");
  assert.equal(beto.engine.snapshot.from, "ana");
  assert.equal(beto.peers.length, 0);
  await beto.engine.accept();
  await ana.engine.tick(); // ana offers
  await flush();
  await beto.engine.tick(); // beto answers
  await flush();
  await ana.engine.tick();
  await ana.engine.tick(); // nothing is sent twice
  assert.deepEqual(server.sent, ["ana>beto:offer", "beto>ana:answer"]);
  assert.match(ana.peers[0].remoteDescription.sdp, /answer beto/);
  ana.peers[0].emit("connected");
  assert.equal(ana.engine.snapshot.members[0].state, "connected");
  assert.equal(ana.engine.settled, true);
  ana.engine.setDeafened(true);
  assert.equal(ana.track.enabled, false);
  assert.deepEqual(JSON.parse(ana.peers[0].sent.at(-1)), { muted: true, deafened: true });
  ana.engine.setMuted(false);
  assert.equal(ana.engine.snapshot.deafened, false);
  assert.equal(ana.track.enabled, true);
  ana.engine.setPushToTalk(true);
  assert.equal(ana.track.enabled, false);
  ana.engine.setTalking(true);
  assert.equal(ana.track.enabled, true);
  await ana.engine.hangUp();
  assert.equal(ana.engine.snapshot.phase, "idle");
  assert.equal(ana.track.stopped, true);
  assert.equal(ana.peers[0].closed, true);
  await beto.engine.tick();
  assert.equal(beto.engine.snapshot.phase, "idle");
  assert.deepEqual(beto.notices, [{ kind: "ended" }]);
});

test("an unanswered call says so, and a connection that never comes up explains itself", async () => {
  const server = fakeServer();
  const ana = side("ana", server);
  await ana.engine.start("beto");
  ana.clock = 45_000;
  server.end();
  await ana.engine.tick();
  assert.deepEqual(ana.notices, [{ kind: "unanswered" }]);

  const beto = side("beto", server);
  await ana.engine.start("beto");
  await beto.engine.tick();
  await beto.engine.accept();
  await ana.engine.tick();
  ana.clock += 26_000;
  await ana.engine.tick();
  assert.deepEqual([ana.engine.snapshot.members[0].state, ana.engine.snapshot.members[0].reason], ["failed", "no_stun"]);
});

test("without a microphone nobody is called", async () => {
  const server = fakeServer();
  const ana = side("ana", server, { getMic: async () => { throw Object.assign(new Error("no"), { name: "NotAllowedError" }); } });
  await ana.engine.start("beto");
  assert.equal(ana.engine.snapshot.phase, "idle");
  assert.equal(ana.engine.snapshot.busy, false);
  assert.equal(ana.notices[0].code, "mic_denied");
  assert.deepEqual((await server.api("beto").poll(0)).call, null);
});

test("a poll answered late cannot end a call placed after it was sent", async () => {
  const server = fakeServer();
  const ana = side("ana", server);
  const real = ana.engine.deps.api.poll;
  let release;
  ana.engine.deps.api.poll = () => new Promise((r) => (release = r));
  const slow = ana.engine.tick();
  await ana.engine.start("beto");
  release({ call: null, signals: [] });
  await slow;
  ana.engine.deps.api.poll = real;
  assert.equal(ana.engine.snapshot.phase, "outgoing");
  assert.deepEqual(ana.notices, []);
});
