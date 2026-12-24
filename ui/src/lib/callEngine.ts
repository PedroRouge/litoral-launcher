/**
 * The life of a call: asks the server who is in it, keeps one WebRTC connection per person and swaps one
 * offer and one answer for each. No React and no browser globals: everything it touches is passed in.
 */
import { ATTEMPT_MS, GATHER_MS, GATHER_SETTLE_MS, GIVE_UP_MS, STUN_SERVERS, UNANSWERED_MS, failReason, peerChanges, shouldOffer } from "./call.ts";
import type { CallPhase, FailReason } from "./call.ts";
import type { Call, CallMember, CallPoll, CallSignal, CallSignalKind, RelayPass, Escalation } from "./types";

export interface CallApi {
  poll(after: number): Promise<CallPoll>;
  start(username: string): Promise<number>;
  accept(id: number): Promise<void>;
  leave(id: number): Promise<void>;
  signal(id: number, to: string, kind: CallSignalKind, sdp: string): Promise<void>;
  /** Asks for everyone to move to the relay. */
  escalate(id: number): Promise<Escalation>;
  token(id: number): Promise<RelayPass>;
}

/** The relay connection: one microphone up, everyone's voice down. */
export interface SfuSession<T> {
  /** Who is in the relay room. */
  names(): string[];
  setTrack(track: T): Promise<void>;
  tell(muted: boolean, deafened: boolean): void;
  close(): void;
}

export interface SfuEvents<S> {
  remote(username: string, stream: S | null): void;
  flags(username: string, muted: boolean, deafened: boolean): void;
  /** Someone arrived or left. */
  changed(): void;
  /** Lost for good: not after `close`. */
  closed(): void;
}

export type SfuConnect<T, S> = (pass: RelayPass, track: T, events: SfuEvents<S>) => Promise<SfuSession<T>>;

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
  /** When they joined, in this computer's clock (ms). */
  since?: number;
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
  /** When I joined, in this computer's clock (ms). */
  since?: number;
  /** The audio goes through the relay. */
  relay?: boolean;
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
  /** Without it, a connection that fails directly stays failed. */
  sfu?: SfuConnect<T, S>;
  /** A voice channel: nobody rings, being alone is normal. */
  room?: boolean;
}

interface Peer<T extends TrackLike, S extends StreamLike<T>> {
  pc: PeerLike<T, S>;
  joinedAt: number;
  channel: ChannelLike;
  sender: SenderLike<T> | null;
  since: number;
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

/** Failures of the relay before saying so. */
const RELAY_TRIES = 2;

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
  /** Server clock minus this one (seconds). */
  private skew: number | null = null;
  /** Direct attempts that ran out, and since when we are trying, per person. */
  private tries = new Map<string, { failed: number; since: number }>();
  /** There is no relay to fall back to. */
  private noRelay = false;
  /** Someone's launcher is too old for the relay; asked again in case they update or leave. */
  private outdated = false;
  private escalating = false;
  private relay: SfuSession<T> | null = null;
  private relayEpoch = 0;
  private relayOpening = false;
  private relayErrors = 0;
  private flags = new Map<string, { muted: boolean; deafened: boolean }>();

  constructor(deps: CallDeps<T, S>) {
    this.deps = deps;
  }

  get snapshot(): CallState {
    return this.state;
  }

  /** True when nothing is pending, so polling can slow down. */
  get settled(): boolean {
    return this.state.members.every((m) => m.state === "connected" || m.state === "failed");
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

  private serverTime(seconds: number | undefined): number | undefined {
    return seconds && this.skew !== null ? (seconds - this.skew) * 1000 : undefined;
  }

  private publish(): void {
    const call = this.call;
    if (!call) return;
    const inRelay = new Set(this.relay?.names() ?? []);
    const members: PeerView[] = call.members.map((m) => {
      const p = this.peers.get(m.username);
      const flags = call.sfu ? this.flags.get(m.username) : p;
      const base = { username: m.username, muted: flags?.muted ?? false, deafened: flags?.deafened ?? false, since: this.serverTime(m.joinedAt) };
      if (m.state === "ringing") return { ...base, state: "ringing" };
      // Only the relay failing too is worth telling: until then it is just "connecting".
      if (call.sfu) {
        if (inRelay.has(m.username)) return { ...base, state: "connected" };
        return this.relayErrors >= RELAY_TRIES || !this.deps.sfu ? { ...base, state: "failed", reason: "relay" } : { ...base, state: "connecting" };
      }
      if (p?.pc.connectionState === "connected") return { ...base, state: "connected" };
      if ((this.noRelay || this.outdated) && (this.tries.get(m.username)?.failed ?? 0) >= 2) {
        return { ...base, state: "failed", reason: this.outdated ? "outdated" : failReason(p?.pc.localDescription?.sdp ?? "") };
      }
      return { ...base, state: "connecting" };
    });
    const phase: CallPhase = call.state === "ringing" ? "incoming" : this.deps.room || call.members.some((m) => m.state === "joined") ? "active" : "outgoing";
    this.set({ phase, id: call.id, from: call.from, members, since: this.serverTime(call.joinedAt), relay: !!call.sfu });
  }

  /** Enters a voice channel. There is nobody to ring: who is inside arrives with the next poll. */
  async enter(id: number): Promise<boolean> {
    if (this.state.busy) return false;
    this.set({ busy: true });
    let entered = false;
    try {
      await this.openMic();
      await this.deps.api.start(String(id));
      this.generation++;
      this.call = { id, state: "joined", from: "", members: [] };
      this.publish();
      entered = true;
    } catch (e) {
      this.closeMic();
      this.deps.notice(problem(e));
    } finally {
      this.set({ busy: false });
    }
    if (entered) await this.tick();
    return entered;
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

  private async apply({ call, signals, now }: CallPoll): Promise<void> {
    if (!call) return this.ended();
    if (now && this.skew === null) this.skew = now - this.now() / 1000;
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
      if (call.sfu) {
        for (const s of signals) this.after = Math.max(this.after, s.id);
        [...this.peers.keys()].forEach((n) => this.closePeer(n));
        this.syncRelay(call);
        return this.publish();
      }
      const present = new Set(call.members.filter((m) => m.state === "joined").map((m) => m.username));
      [...this.tries.keys()].filter((n) => !present.has(n)).forEach((n) => this.tries.delete(n));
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
      this.watch();
    }
    this.publish();
  }

  /**
   * Gives each direct connection a few seconds: the first that runs out is rebuilt without a word, the
   * second moves the whole call to the relay. Only the side that offers rebuilds; the other one waits.
   */
  private watch(): void {
    for (const [name, peer] of [...this.peers]) {
      if (peer.pc.connectionState === "connected") {
        this.tries.delete(name);
        continue;
      }
      const t = this.tries.get(name) ?? { failed: 0, since: peer.since };
      this.tries.set(name, t);
      const offers = shouldOffer(this.deps.me(), name);
      const over = peer.pc.connectionState === "failed" || this.now() - peer.since >= ATTEMPT_MS;
      if (offers && t.failed === 0 && over) {
        t.failed = 1;
        this.rebuild(name);
      } else if (offers ? t.failed >= 1 && over : this.now() - t.since >= GIVE_UP_MS) {
        t.failed = 2;
        void this.escalate();
      }
    }
  }

  private rebuild(username: string): void {
    const member = this.call?.members.find((m) => m.username === username && m.state === "joined");
    if (!member) return;
    this.closePeer(username);
    void this.negotiate(username, this.openPeer(member), "offer");
  }

  private async escalate(): Promise<void> {
    const call = this.call;
    if (!call || this.noRelay || this.escalating) return;
    this.escalating = true;
    const current = this.generation;
    try {
      const answer = this.deps.sfu ? await this.deps.api.escalate(call.id) : "none";
      if (current !== this.generation) return;
      // When it moved, the next poll says so to everyone, me included.
      this.noRelay = answer === "none";
      this.outdated = answer === "outdated";
      this.publish();
    } catch {
      // Asked again on the next poll.
    } finally {
      this.escalating = false;
    }
  }

  /* ---------- relay ---------- */

  /** Connected only while there is someone to talk to: an empty room would waste the relay's minutes. */
  private syncRelay(call: Call): void {
    const epoch = call.epoch ?? 0;
    const wanted = call.members.some((m) => m.state === "joined");
    if (this.relay && (!wanted || epoch !== this.relayEpoch)) this.closeRelay();
    if (wanted && !this.relay && !this.relayOpening && this.relayErrors < RELAY_TRIES) void this.openRelay(call.id, epoch);
  }

  private async openRelay(id: number, epoch: number): Promise<void> {
    const connect = this.deps.sfu;
    const track = this.mic?.getAudioTracks()[0];
    if (!connect || !track) return;
    this.relayOpening = true;
    const current = this.generation;
    const mine = () => current === this.generation;
    let session: SfuSession<T> | null = null;
    try {
      const pass = await this.deps.api.token(id);
      if (!mine()) return;
      session = await connect(pass, track, {
        remote: (name, stream) => mine() && this.deps.remote(name, stream),
        flags: (name, muted, deafened) => {
          if (!mine()) return;
          this.flags.set(name, { muted, deafened });
          this.publish();
        },
        changed: () => {
          if (!mine()) return;
          this.tellRelay();
          this.publish();
        },
        closed: () => {
          if (!mine() || this.relay !== session) return;
          this.relay = null;
          this.publish();
        },
      });
      if (!mine()) return session.close();
      this.relay = session;
      this.relayEpoch = epoch;
      this.relayErrors = 0;
      this.everConnected = true;
      // The microphone may have been changed while connecting.
      const latest = this.mic?.getAudioTracks()[0];
      if (latest && latest !== track) await session.setTrack(latest);
      this.tellRelay();
    } catch {
      if (mine()) this.relayErrors++;
    } finally {
      this.relayOpening = false;
      if (mine()) this.publish();
    }
  }

  private tellRelay(): void {
    this.relay?.tell(this.state.muted || this.state.deafened, this.state.deafened);
  }

  private closeRelay(): void {
    const relay = this.relay;
    if (!relay) return;
    this.relay = null;
    const names = relay.names();
    relay.close();
    names.forEach((n) => this.deps.remote(n, null));
    this.flags.clear();
  }

  /** Starts over with someone who did not connect. Either side may do it: the other one rebuilds on the new offer. */
  retry(username: string): void {
    if (this.call?.state !== "joined") return;
    this.tries.delete(username);
    this.noRelay = false;
    this.outdated = false;
    this.relayErrors = 0;
    if (this.call.sfu) this.syncRelay(this.call);
    else this.rebuild(username);
    this.publish();
  }

  private async receive(s: CallSignal): Promise<void> {
    let peer = this.peers.get(s.from);
    if (!peer) return;
    try {
      if (s.kind === "offer") {
        const unanswered = !!peer.pc.localDescription && !peer.pc.remoteDescription;
        // Both started over at once: the offer of the side that normally makes it wins.
        if (unanswered && shouldOffer(this.deps.me(), s.from) && this.now() - peer.since <= ATTEMPT_MS) return;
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

  /** Waits for the addresses, but not for every network adapter to give up. */
  private gathered(pc: PeerLike<T, S>): Promise<void> {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
      let settle: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        clearTimeout(timer);
        clearTimeout(settle);
        pc.removeEventListener("icegatheringstatechange", check);
        pc.removeEventListener("icecandidate", candidate);
        resolve();
      };
      const check = () => {
        if (pc.iceGatheringState === "complete") done();
      };
      const candidate = (e: unknown) => {
        // Borrowed edge: the browser's RTCPeerConnectionIceEvent.
        const found = (e as { candidate?: { candidate?: string } | null }).candidate;
        if (!found) done();
        else if (/ typ (srflx|relay) /.test(found.candidate ?? "")) settle ??= setTimeout(done, GATHER_SETTLE_MS);
      };
      const timer = setTimeout(done, this.deps.gatherMs ?? GATHER_MS);
      pc.addEventListener("icegatheringstatechange", check);
      pc.addEventListener("icecandidate", candidate);
    });
  }

  private openPeer(m: CallMember): Peer<T, S> {
    const pc = this.deps.createPeer({ iceServers: STUN_SERVERS });
    const track = this.mic?.getAudioTracks()[0];
    const channel = pc.createDataChannel("state", { negotiated: true, id: 0 });
    const peer: Peer<T, S> = { pc, joinedAt: m.joinedAt, channel, sender: track && this.mic ? pc.addTrack(track, this.mic) : null, since: this.now(), muted: false, deafened: false };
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
      if (pc.connectionState === "connected") {
        this.everConnected = true;
        this.tries.delete(m.username);
      }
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
    this.closeRelay();
    this.closeMic();
    this.tries.clear();
    this.skew = null;
    this.noRelay = false;
    this.outdated = false;
    this.relayErrors = 0;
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
    this.tellRelay();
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
      await this.relay?.setTrack(track);
      this.deps.local(next);
    } catch (e) {
      this.micDevice = before;
      this.deps.notice(problem(e));
    }
  }
}
