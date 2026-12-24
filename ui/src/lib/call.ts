/** Voice call rules with no React and no browser in them (tested with `npm test`). */
import type { CallMember } from "./types";

export const STUN_SERVERS = [{ urls: "stun:stun.cloudflare.com:3478" }];
export const MAX_PEOPLE = 4;
/** Candidates travel inside the offer and the answer, so we wait for them this long at most. */
export const GATHER_MS = 2_500;
/** Once a public address showed up, only this much longer: waiting for every adapter to give up took seconds. */
export const GATHER_SETTLE_MS = 200;
/** One direct attempt. The first that runs out is tried again; the second moves everyone to the relay. */
export const ATTEMPT_MS = 8_000;
/** For the side that only answers, in case no offer ever arrives. */
export const GIVE_UP_MS = 2 * ATTEMPT_MS + 4_000;
/** Ringing longer than this and then nothing means nobody answered. */
export const UNANSWERED_MS = 40_000;

/** Exactly one side of each pair makes the offer: the name that sorts first. */
export const shouldOffer = (me: string, other: string): boolean => me.toLowerCase() < other.toLowerCase();

/** What to close and what to open so the connections match who is in the call. */
export function peerChanges(current: ReadonlyMap<string, number>, members: readonly CallMember[]): { drop: string[]; add: CallMember[] } {
  const wanted = new Map(members.filter((m) => m.state === "joined").map((m) => [m.username, m]));
  return {
    drop: [...current].filter(([name, joinedAt]) => wanted.get(name)?.joinedAt !== joinedAt).map(([name]) => name),
    add: [...wanted.values()].filter((m) => current.get(m.username) !== m.joinedAt),
  };
}

export type FailReason = "no_stun" | "nat" | "relay" | "outdated";

/** Why a direct connection did not happen, from the addresses our own description managed to find. */
export const failReason = (localSdp: string): "no_stun" | "nat" => (/ typ (srflx|relay) /.test(localSdp) ? "nat" : "no_stun");

export type CallPhase = "idle" | "incoming" | "outgoing" | "active";

/**
 * How long until the next poll. Quick while something is being set up, slow once everyone is connected,
 * and with no call only often enough to notice it ringing.
 */
export function pollDelay(phase: CallPhase, settled: boolean, friendsOnline: boolean): number {
  if (phase === "idle") return friendsOnline ? 10_000 : 30_000;
  if (!settled) return 1_000;
  return phase === "active" ? 5_000 : 1_500;
}

/** Level above which someone counts as talking, and how long the mark stays after they stop. */
const SPEAK_LEVEL = 0.035;
/** My own microphone is judged lower: a quiet one must still light my face, and noise suppression keeps silence near 0. */
export const SELF_SPEAK_LEVEL = 0.012;
const SPEAK_HOLD_MS = 280;

export function speaking(level: number, lastLoud: number, now: number, threshold = SPEAK_LEVEL): { on: boolean; lastLoud: number } {
  const loud = level >= threshold ? now : lastLoud;
  return { on: now - loud < SPEAK_HOLD_MS, lastLoud: loud };
}

/** Loudness (root mean square) of one window of samples centred on 0. */
export function rms(samples: Float32Array): number {
  let sum = 0;
  for (const s of samples) sum += s * s;
  return Math.sqrt(sum / Math.max(1, samples.length));
}

export interface CallPrefs {
  mic: string;
  speaker: string;
  ptt: boolean;
  /** `KeyboardEvent.code`. */
  pttKey: string;
  /** Per person, 0 to 1. */
  volumes: Record<string, number>;
}

export const DEFAULT_CALL_PREFS: CallPrefs = { mic: "", speaker: "", ptt: false, pttKey: "F8", volumes: {} };

/** Keys that both the browser and the system can name the same way, and that are safe to reserve. */
export const usableKey = (code: string): boolean => /^(Key[A-Z]|Digit[0-9]|F([1-9]|1[0-2])|Numpad[0-9]|Backquote|Insert|Home|End|PageUp|PageDown|Pause|ScrollLock)$/.test(code);

export const keyLabel = (code: string): string => (code === "Backquote" ? "`" : code.replace(/^(Key|Digit)/, "").replace(/^Numpad/, "Num "));

export function parsePrefs(raw: string | null): CallPrefs {
  let v: Partial<Record<keyof CallPrefs, unknown>> = {};
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    if (parsed && typeof parsed === "object") v = parsed;
  } catch {
    /* damaged: defaults */
  }
  const text = (x: unknown) => (typeof x === "string" ? x : "");
  const volumes: Record<string, number> = {};
  if (v.volumes && typeof v.volumes === "object") {
    for (const [name, n] of Object.entries(v.volumes)) if (typeof n === "number" && n >= 0 && n <= 1) volumes[name] = n;
  }
  return { mic: text(v.mic), speaker: text(v.speaker), ptt: v.ptt === true, pttKey: usableKey(text(v.pttKey)) ? text(v.pttKey) : DEFAULT_CALL_PREFS.pttKey, volumes };
}

/** `m:ss`, or `h:mm:ss` past the hour. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}
