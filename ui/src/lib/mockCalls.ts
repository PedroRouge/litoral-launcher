/**
 * Calls for the browser build (`npm run dev`). The friends are bots living in this page, with real WebRTC
 * connections and a beeping voice, so the screens can be reviewed without the server.
 * Try: `window.__mockRing("Alex_Lit")`, and `sessionStorage.mockNoAnswer` / `mockCallFail`.
 */
import { GATHER_MS, MAX_PEOPLE, STUN_SERVERS, shouldOffer } from "./call";
import type { Call, CallPoll, CallSignal, CallSignalKind } from "./types";

const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));
const flag = (name: string) => !!window.sessionStorage.getItem(name);
const OFFLINE = ["Nico_77"];

/** A voice: short beeps, loud enough to light the "talking" mark. Stopping its track closes its engine. */
export function fakeVoice(pitch: number, level = 0.09): MediaStream {
  const ctx = new AudioContext();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  const out = ctx.createMediaStreamDestination();
  osc.frequency.value = pitch;
  gain.gain.value = 0;
  for (let i = 0; i < 400; i++) {
    const at = ctx.currentTime + i * 3 + (pitch % 7) / 4;
    gain.gain.setValueAtTime(level, at);
    gain.gain.setValueAtTime(0, at + 1.1);
  }
  osc.connect(gain).connect(out);
  osc.start();
  void ctx.resume().catch(() => undefined);
  out.stream.getAudioTracks().forEach((t) => {
    const stop = t.stop.bind(t);
    t.stop = () => {
      stop();
      if (ctx.state !== "closed") void ctx.close();
    };
  });
  return out.stream;
}

interface Bot {
  state: "ringing" | "joined";
  joinedAt: number;
  pc: RTCPeerConnection | null;
  voice: MediaStream | null;
}

let me = "pedro";
/** The signed-in name of the preview, which decides who offers. */
function readMe() {
  const raw = window.sessionStorage.getItem("mockLitoral");
  if (raw) me = (JSON.parse(raw) as { name: string }).name;
}
let callId = 0;
let from = "";
let myState: "ringing" | "joined" | null = null;
let nextSignal = 0;
let joins = 0;
let inbox: CallSignal[] = [];
const bots = new Map<string, Bot>();

function hush(bot: Bot) {
  bot.pc?.close();
  bot.voice?.getTracks().forEach((t) => t.stop());
  bot.pc = null;
  bot.voice = null;
}

function end() {
  bots.forEach(hush);
  bots.clear();
  myState = null;
  inbox = [];
}

export const gathered = (pc: RTCPeerConnection) =>
  Promise.race([
    wait(GATHER_MS),
    new Promise<void>((r) => {
      if (pc.iceGatheringState === "complete") r();
      else pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && r());
    }),
  ]);

function connect(bot: Bot, name: string): RTCPeerConnection {
  hush(bot);
  const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
  const voice = fakeVoice(220 + name.length * 37);
  voice.getAudioTracks().forEach((t) => pc.addTrack(t, voice));
  const channel = pc.createDataChannel("state", { negotiated: true, id: 0 });
  channel.onopen = () => channel.send(JSON.stringify({ muted: name === "Sami", deafened: false }));
  bot.pc = pc;
  bot.voice = voice;
  return pc;
}

async function describe(name: string, pc: RTCPeerConnection, kind: CallSignalKind) {
  await pc.setLocalDescription(kind === "offer" ? await pc.createOffer() : await pc.createAnswer());
  await gathered(pc);
  const sdp = pc.localDescription?.sdp;
  if (sdp && bots.get(name)?.pc === pc) inbox.push({ id: ++nextSignal, from: name, kind, sdp });
}

/** The bot offers when its name sorts first, like a real launcher. */
function maybeOffer(name: string) {
  const bot = bots.get(name);
  if (!bot || bot.state !== "joined" || myState !== "joined" || flag("mockCallFail") || !shouldOffer(name, me)) return;
  void describe(name, connect(bot, name), "offer");
}

const newBot = (state: Bot["state"]): Bot => ({ state, joinedAt: state === "joined" ? ++joins : 0, pc: null, voice: null });

function ring(name: string) {
  if (myState) return;
  const id = ++callId;
  from = name;
  myState = "ringing";
  bots.set(name, newBot("joined"));
  window.setTimeout(() => callId === id && myState === "ringing" && end(), 45_000);
}
if (typeof window !== "undefined") (window as unknown as { __mockRing?: (name: string) => void }).__mockRing = ring;

export const mockCalls = {
  poll: async (after: number): Promise<CallPoll> => {
    readMe();
    inbox = inbox.filter((s) => s.id > after);
    if (!myState) return { call: null, signals: [] };
    const call: Call = { id: callId, state: myState, from, members: [...bots].map(([username, b]) => ({ username, state: b.state, joinedAt: b.joinedAt })) };
    return { call, signals: [...inbox] };
  },
  start: async (username: string): Promise<number> => {
    await wait(250);
    if (OFFLINE.includes(username)) throw new Error("offline: That friend is not online.");
    if (bots.size >= MAX_PEOPLE - 1) throw new Error(`call_full: Calls hold up to ${MAX_PEOPLE} people.`);
    if (!myState) {
      callId++;
      from = "";
      myState = "joined";
    }
    const bot = newBot("ringing");
    bots.set(username, bot);
    const id = callId;
    window.setTimeout(() => {
      if (callId !== id || bots.get(username) !== bot) return;
      if (flag("mockNoAnswer")) {
        bots.delete(username);
        if (!bots.size) end();
        return;
      }
      bot.state = "joined";
      bot.joinedAt = ++joins;
      maybeOffer(username);
    }, 2500);
    return callId;
  },
  accept: async (id: number): Promise<void> => {
    await wait(150);
    if (id !== callId || !myState) throw new Error("call_ended: That call already ended.");
    myState = "joined";
    bots.forEach((_, name) => maybeOffer(name));
  },
  leave: async (id: number): Promise<void> => {
    if (id === callId) end();
  },
  signal: async (id: number, to: string, kind: CallSignalKind, sdp: string): Promise<void> => {
    const bot = bots.get(to);
    if (id !== callId || !bot) throw new Error("call_ended: That call already ended.");
    if (flag("mockCallFail")) return;
    if (kind === "offer") {
      const pc = connect(bot, to);
      await pc.setRemoteDescription({ type: "offer", sdp });
      void describe(to, pc, "answer");
    } else await bot.pc?.setRemoteDescription({ type: "answer", sdp });
  },
};
