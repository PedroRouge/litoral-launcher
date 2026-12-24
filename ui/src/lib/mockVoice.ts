/**
 * Voice channels for the browser build: whoever the preview lists in a channel is a bot with a real WebRTC
 * connection and a beeping voice. `sessionStorage.mockCallFail` makes the connections fail.
 */
import { STUN_SERVERS, shouldOffer } from "./call";
import { fakeVoice, gathered } from "./mockCalls";
import { mockVoiceRoom } from "./mockCommunities";
import type { CallPoll, CallSignal, CallSignalKind } from "./types";

interface Bot {
  pc: RTCPeerConnection;
  voice: MediaStream;
}

const bots = new Map<string, Bot>();
let room = 0;
let since = 0;
let nextSignal = 0;
let inbox: CallSignal[] = [];

const clock = () => Math.floor(Date.now() / 1000);
const myName = () => (JSON.parse(window.sessionStorage.getItem("mockLitoral") ?? "null") as { name?: string } | null)?.name ?? "Steve";
const inside = () => mockVoiceRoom(room)?.members.filter((m) => m.username !== myName()) ?? [];

function hush(name: string) {
  const bot = bots.get(name);
  if (!bot) return;
  bot.pc.close();
  bot.voice.getTracks().forEach((t) => t.stop());
  bots.delete(name);
}

function connect(name: string): RTCPeerConnection {
  hush(name);
  const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
  const voice = fakeVoice(220 + name.length * 37);
  voice.getAudioTracks().forEach((t) => pc.addTrack(t, voice));
  const channel = pc.createDataChannel("state", { negotiated: true, id: 0 });
  channel.onopen = () => channel.send(JSON.stringify({ muted: false, deafened: false }));
  bots.set(name, { pc, voice });
  return pc;
}

async function describe(name: string, pc: RTCPeerConnection, kind: CallSignalKind) {
  await pc.setLocalDescription(kind === "offer" ? await pc.createOffer() : await pc.createAnswer());
  await gathered(pc);
  const sdp = pc.localDescription?.sdp;
  if (sdp && bots.get(name)?.pc === pc) inbox.push({ id: ++nextSignal, from: name, kind, sdp });
}

function end() {
  const channel = mockVoiceRoom(room);
  if (channel) channel.members = channel.members.filter((m) => m.username !== myName());
  [...bots.keys()].forEach(hush);
  room = 0;
  inbox = [];
}

export const mockVoice = {
  join: async (channel: number): Promise<void> => {
    end();
    const target = mockVoiceRoom(channel);
    if (!target) throw new Error("channel_gone: That channel is not available.");
    room = channel;
    since = clock();
    if (!target.members.length) target.started = Date.now();
    target.members.push({ username: myName(), seconds: 0 });
    if (window.sessionStorage.getItem("mockCallFail")) return;
    for (const m of inside()) if (shouldOffer(m.username, myName())) void describe(m.username, connect(m.username), "offer");
  },
  leave: async (channel: number): Promise<void> => {
    if (channel === room) end();
  },
  poll: async (channel: number, after: number): Promise<CallPoll> => {
    inbox = inbox.filter((s) => s.id > after);
    if (channel !== room || !mockVoiceRoom(channel)) return { call: null, signals: [] };
    const now = clock();
    const members = inside().map((m) => ({ username: m.username, state: "joined" as const, joinedAt: now - m.seconds - (now - since) }));
    return { now, call: { id: channel, state: "joined", from: "", joinedAt: Math.floor((mockVoiceRoom(channel)?.started ?? Date.now()) / 1000), members }, signals: [...inbox] };
  },
  signal: async (channel: number, to: string, kind: CallSignalKind, sdp: string): Promise<void> => {
    if (channel !== room || window.sessionStorage.getItem("mockCallFail")) return;
    if (kind === "offer") {
      const pc = connect(to);
      await pc.setRemoteDescription({ type: "offer", sdp });
      void describe(to, pc, "answer");
    } else await bots.get(to)?.pc.setRemoteDescription({ type: "answer", sdp });
  },
};
