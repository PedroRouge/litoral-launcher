/**
 * The life of a call: asks the server who is in it, keeps one WebRTC connection per person and swaps one
 * offer and one answer for each. No React and no browser globals: everything it touches is passed in.
 */
import { CONNECT_MS, GATHER_MS, STUN_SERVERS, UNANSWERED_MS, failReason, peerChanges, shouldOffer } from "./call.ts";
import type { CallPhase, FailReason } from "./call.ts";
import type { Call, CallMember, CallPoll, CallSignal, CallSignalKind } from "./types";

export interface CallApi {
  poll(after: number): Promise<CallPoll>;
  start(username: string): Promise<number>;
  accept(id: number): Promise<void>;
  leave(id: number): Promise<void>;
  signal(id: number, to: string, kind: CallSignalKind, sdp: string): Promise<void>;
}

export interface ChannelLike {
  readyState: string;
  send(data: string): void;
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
}

export interface SenderLike<T> {
  replaceTrack(track: T): Promise<void>;
}

export interface TrackLike {
  enabled: boolean;
  stop(): void;
}

export interface StreamLike<T extends TrackLike> {
  getAudioTracks(): T[];
}

export interface PeerLike<T extends TrackLike, S extends StreamLike<T>> {
  readonly connectionState: string;
  readonly iceGatheringState: string;
  readonly localDescription: { sdp: string } | null;
  readonly remoteDescription: unknown;
  addTrack(track: T, stream: S): SenderLike<T>;
  createDataChannel(label: string, options: { negotiated: boolean; id: number }): ChannelLike;
  createOffer(): Promise<{ type: "offer" | "answer"; sdp?: string }>;
  createAnswer(): Promise<{ type: "offer" | "answer"; sdp?: string }>;
  setLocalDescription(d: { type: "offer" | "answer"; sdp?: string }): Promise<void>;
  setRemoteDescription(d: { type: "offer" | "answer"; sdp: string }): Promise<void>;
  addEventListener(type: string, cb: (e: unknown) => void): void;
  removeEventListener(type: string, cb: (e: unknown) => void): void;
  close(): void;
}

export interface PeerView {
  username: string;
  state: "ringing" | "connecting" | "connected" | "failed";
  reason?: FailReason;
  muted: boolean;
  deafened: boolean;
}

export interface CallState {
  phase: CallPhase;
  id: number;
  from: string;
  members: PeerView[];
  muted: boolean;
  deafened: boolean;
  /** Waiting for the server or the microphone after a click. */
  busy: boolean;
}

export type CallNotice = { kind: "unanswered" } | { kind: "ended" } | { kind: "error"; code: string; message: string };

export interface CallDeps<T extends TrackLike, S extends StreamLike<T>> {
  api: CallApi;
  me: () => string;
  createPeer: (config: { iceServers: { urls: string }[] }) => PeerLike<T, S>;
  getMic: (deviceId: string) => Promise<S>;
  /** Plays or forgets what a person says. */
  remote: (username: string, stream: S | null) => void;
  local: (stream: S | null) => void;
  notice: (n: CallNotice) => void;
  changed: (s: CallState) => void;
  now?: () => number;
  gatherMs?: number;
}

interface Peer<T extends TrackLike, S extends StreamLike<T>> {
  pc: PeerLike<T, S>;
  joinedAt: number;
  channel: ChannelLike;
  sender: SenderLike<T> | null;
  since: number;
  connected: boolean;
  muted: boolean;
  deafened: boolean;
}

const IDLE: CallState = { phase: "idle", id: 0, from: "", members: [], muted: false, deafened: false, busy: false };

/** `code: message` errors from the app, or anything else. */
function problem(e: unknown): { kind: "error"; code: string; message: string } {
  const code = e && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : "";
  const name = e && typeof e === "object" && "name" in e && typeof e.name === "string" ? e.name : "";
  const mic = name === "NotAllowedError" ? "mic_denied" : name === "NotFoundError" || name === "OverconstrainedError" || name === "NotReadableError" ? "mic_missing" : "";
  return { kind: "error", code: mic || code, message: e instanceof Error ? e.message : String(e) };
}

export class CallEngine<T extends TrackLike, S extends StreamLike<T>> {
  private deps: CallDeps<T, S>;
  private state: CallState = IDLE;
  private call: Call | null = null;
  private peers = new Map<string, Peer<T, S>>();
  private mic: S | null = null;
  private micDevice = "";
  private after = 0;
  private ptt = false;
  private talking = false;
  private polling = false;
  /** Bumped on hang up, so that answers to questions asked before it are ignored. */
  private generation = 0;
  private dialedAt: number | null = null;
  private everConnected = false;

  constructor(deps: CallDeps<T, S>) {
    this.deps = deps;
  }

  get snapshot(): CallState {
    return this.state;
  }

  /** True when nothing is pending, so polling can slow down. */
  get settled(): boolean {
    return this.state.members.every((m) => m.state === "connected");
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private set(patch: Partial<CallState>): void {
    const next = { ...this.state, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    this.deps.changed(next);
  }

  private publish(): void {
    const call = this.call;
    if (!call) return;
    const members: PeerView[] = call.members.map((m) => {
      const p = this.peers.get(m.username);
      const base = { username: m.username, muted: p?.muted ?? false, deafened: p?.deafened ?? false };
      if (m.state === "ringing") return { ...base, state: "ringing" };
      if (!p) return { ...base, state: "connecting" };
      if (p.pc.connectionState === "connected") return { ...base, state: "connected" };
      if (p.pc.connectionState === "failed" || (!p.connected && this.now() - p.since > CONNECT_MS)) {
        return { ...base, state: "failed", reason: failReason(p.pc.localDescription?.sdp ?? "") };
      }
      return { ...base, state: "connecting" };
    });
    const phase: CallPhase = call.state === "ringing" ? "incoming" : call.members.some((m) => m.state === "joined") ? "active" : "outgoing";
    this.set({ phase, id: call.id, from: call.from, members });
  }

  async start(username: string): Promise<void> {
    if (this.state.busy) return;
    this.set({ busy: true });
    const gen = this.generation;
    try {
      // The microphone first: without it there is no point in ringing anyone.
      await this.openMic();
      const id = await this.deps.api.start(username);
      if (gen !== this.generation) return void (await this.deps.api.leave(id));
      // A poll sent before the call existed must not end it when it arrives.
      this.generation++;
      if (!this.call) {
        this.dialedAt = this.now();
        this.call = { id, state: "joined", from: "", members: [{ username, state: "ringing", joinedAt: 0 }] };
        this.publish();
      }
    } catch (e) {
      if (!this.call) this.closeMic();
      this.deps.notice(problem(e));
    } finally {
      this.set({ busy: false });
    }
    await this.tick();
  }

  async accept(): Promise<void> {
    const call = this.call;
    if (!call || call.state !== "ringing" || this.state.busy) return;
    this.set({ busy: true });
    try {
      await this.openMic();
      await this.deps.api.accept(call.id);
      // Nor may one from before the answer put it back to ringing.
      this.generation++;
      this.call = { ...call, state: "joined" };
      this.publish();
    } catch (e) {
      const p = problem(e);
      // A microphone problem leaves it ringing, so it can be fixed and answered.
      if (p.code === "call_ended") this.reset();
      else this.closeMic();
      this.deps.notice(p);
    } finally {
      this.set({ busy: false });
    }
    await this.tick();
  }

  /** Declines or hangs up. The window side ends at once; the server is told in the background. */
  async hangUp(): Promise<void> {
    const id = this.call?.id;
    this.reset();
    if (id === undefined) return;
    try {
      await this.deps.api.leave(id);
    } catch {
      // The server drops whoever stops asking, so it ends there too.
    }
  }

  async tick(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    const gen = this.generation;
    try {
      const poll = await this.deps.api.poll(this.after);
      if (gen !== this.generation) return;
      await this.apply(poll);
    } catch {
      // Offline for a moment: the audio keeps flowing and the next poll tries again.
      if (gen === this.generation) this.publish();
    } finally {
      this.polling = false;
    }
  }

  private async apply({ call, signals }: CallPoll): Promise<void> {
    if (!call) return this.ended();
    if (this.call && this.call.id !== call.id) this.reset();
    // A different call resets first, which moves the generation: what follows belongs to the new one.
    const current = this.generation;
    this.call = call;
    if (call.state === "joined") {
      // The window was reopened in the middle of a call, or accept happened elsewhere.
      if (!this.mic) {
        try {
          await this.openMic();
        } catch (e) {
          this.deps.notice(problem(e));
          return this.hangUp();
        }
        if (current !== this.generation) return;
      }
      const { drop, add } = peerChanges(new Map([...this.peers].map(([n, p]) => [n, p.joinedAt])), call.members);
      drop.forEach((n) => this.closePeer(n));
      for (const m of add) {
        const peer = this.openPeer(m);
        if (shouldOffer(this.deps.me(), m.username)) void this.negotiate(m.username, peer, "offer");
      }
      for (const s of signals) {
        this.after = Math.max(this.after, s.id);
        await this.receive(s);
        if (current !== this.generation) return;
      }
    }
    this.publish();
  }

  /** Starts over with someone who did not connect. Either side may do it: the other one rebuilds on the new offer. */
  retry(username: string): void {
    const member = this.call?.members.find((m) => m.username === username && m.state === "joined");
    if (!member || this.call?.state !== "joined") return;
    this.closePeer(username);
    void this.negotiate(username, this.openPeer(member), "offer");
    this.publish();
  }

  private async receive(s: CallSignal): Promise<void> {
    let peer = this.peers.get(s.from);
    if (!peer) return;
    try {
      if (s.kind === "offer") {
        const unanswered = !!peer.pc.localDescription && !peer.pc.remoteDescription;
        // Both started over at once: the offer of the side that normally makes it wins.
        if (unanswered && shouldOffer(this.deps.me(), s.from) && this.now() - peer.since <= CONNECT_MS) return;
        // A second offer means they are starting over.
        if (unanswered || peer.pc.remoteDescription) {
          const member = { username: s.from, state: "joined" as const, joinedAt: peer.joinedAt };
          this.closePeer(s.from);
          peer = this.openPeer(member);
        }
        await peer.pc.setRemoteDescription({ type: "offer", sdp: s.sdp });
        void this.negotiate(s.from, peer, "answer");
      } else if (peer.pc.localDescription && !peer.pc.remoteDescription) {
        await peer.pc.setRemoteDescription({ type: "answer", sdp: s.sdp });
      }
    } catch {
      // A description from a connection that is gone: it will show as not connected.
    }
  }

  private async negotiate(username: string, peer: Peer<T, S>, kind: CallSignalKind): Promise<void> {
    const call = this.call;
    if (!call) return;
    const current = () => this.peers.get(username) === peer;
    try {
      const description = kind === "offer" ? await peer.pc.createOffer() : await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(description);
      await this.gathered(peer.pc);
      const sdp = peer.pc.localDescription?.sdp;
      if (current() && sdp) await this.deps.api.signal(call.id, username, kind, sdp);
    } catch {
      // Rebuilt by the next poll, which sends a fresh offer.
      if (current() && kind === "offer") this.closePeer(username);
    }
  }

  private gathered(pc: PeerLike<T, S>): Promise<void> {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        pc.removeEventListener("icegatheringstatechange", check);
        resolve();
      };
      const check = () => {
        if (pc.iceGatheringState === "complete") done();
      };
      const timer = setTimeout(done, this.deps.gatherMs ?? GATHER_MS);
      pc.addEventListener("icegatheringstatechange", check);
    });
  }

  private openPeer(m: CallMember): Peer<T, S> {
    const pc = this.deps.createPeer({ iceServers: STUN_SERVERS });
    const track = this.mic?.getAudioTracks()[0];
    const channel = pc.createDataChannel("state", { negotiated: true, id: 0 });
    const peer: Peer<T, S> = { pc, joinedAt: m.joinedAt, channel, sender: track && this.mic ? pc.addTrack(track, this.mic) : null, since: this.now(), connected: false, muted: false, deafened: false };
    channel.onopen = () => this.tell(peer);
    channel.onmessage = (e) => {
      try {
        const v: unknown = JSON.parse(String(e.data));
        if (!v || typeof v !== "object") return;
        peer.muted = "muted" in v && v.muted === true;
        peer.deafened = "deafened" in v && v.deafened === true;
        this.publish();
      } catch {
        /* not ours */
      }
    };
    pc.addEventListener("track", (e) => {
      // Borrowed edge: the browser's RTCTrackEvent, whose streams are the S we were given.
      const stream = (e as { streams?: S[] }).streams?.[0];
      if (stream && this.peers.get(m.username) === peer) this.deps.remote(m.username, stream);
    });
    pc.addEventListener("connectionstatechange", () => {
      if (pc.connectionState === "connected") peer.connected = this.everConnected = true;
      if (this.peers.get(m.username) === peer) this.publish();
    });
    this.peers.set(m.username, peer);
    return peer;
  }

  private closePeer(username: string): void {
    const peer = this.peers.get(username);
    if (!peer) return;
    this.peers.delete(username);
    peer.pc.close();
    this.deps.remote(username, null);
  }

  private ended(): void {
    const call = this.call;
    if (!call) return;
    const unanswered = call.state === "joined" && !this.everConnected && this.dialedAt !== null && this.now() - this.dialedAt >= UNANSWERED_MS;
    this.reset();
    this.deps.notice({ kind: unanswered ? "unanswered" : "ended" });
  }

  private reset(): void {
    this.generation++;
    this.call = null;
    [...this.peers.keys()].forEach((n) => this.closePeer(n));
    this.closeMic();
    this.after = 0;
    this.dialedAt = null;
    this.everConnected = false;
    this.talking = false;
    this.set({ ...IDLE, busy: this.state.busy });
  }

  /* ---------- microphone ---------- */

  private async openMic(): Promise<void> {
    if (this.mic) return;
    const gen = this.generation;
    const mic = await this.deps.getMic(this.micDevice);
    if (gen !== this.generation || this.mic) return mic.getAudioTracks().forEach((t) => t.stop());
    this.mic = mic;
    this.gate();
    this.deps.local(mic);
  }

  private closeMic(): void {
    if (!this.mic) return;
    this.mic.getAudioTracks().forEach((t) => t.stop());
    this.mic = null;
    this.deps.local(null);
  }

  /** The microphone only sends when nothing says otherwise. */
  private gate(): void {
    const open = !this.state.muted && !this.state.deafened && (!this.ptt || this.talking);
    this.mic?.getAudioTracks().forEach((t) => (t.enabled = open));
  }

  private tell(peer: Peer<T, S>): void {
    if (peer.channel.readyState === "open") peer.channel.send(JSON.stringify({ muted: this.state.muted || this.state.deafened, deafened: this.state.deafened }));
  }

  private audioChanged(patch: Partial<CallState>): void {
    this.set(patch);
    this.gate();
    this.peers.forEach((p) => this.tell(p));
  }

  setMuted(muted: boolean): void {
    // Unmuting also undoes deafening: nobody means to talk without hearing the answer.
    this.audioChanged(muted ? { muted } : { muted, deafened: false });
  }

  setDeafened(deafened: boolean): void {
    this.audioChanged({ deafened });
  }

  setPushToTalk(on: boolean): void {
    this.ptt = on;
    this.talking = false;
    this.gate();
  }

  setTalking(down: boolean): void {
    this.talking = down;
    this.gate();
  }

  /** Changes microphone, also in the middle of a call. */
  async setMic(deviceId: string): Promise<void> {
    if (deviceId === this.micDevice) return;
    const before = this.micDevice;
    this.micDevice = deviceId;
    if (!this.mic) return;
    const gen = this.generation;
    try {
      const next = await this.deps.getMic(deviceId);
      const track = next.getAudioTracks()[0];
      if (gen !== this.generation || !track) return next.getAudioTracks().forEach((t) => t.stop());
      this.mic.getAudioTracks().forEach((t) => t.stop());
      this.mic = next;
      this.gate();
      await Promise.all([...this.peers.values()].map((p) => p.sender?.replaceTrack(track)));
      this.deps.local(next);
    } catch (e) {
      this.micDevice = before;
      this.deps.notice(problem(e));
    }
  }
}
