/** Chat rules with no React in them (tested with `npm test`). */
import type { ChatMessage, ChatReaction } from "./types";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT = 500;
export const MAX_RECORD_SECONDS = 5 * 60;

/** Same list the server accepts. The extension decides when the system gives no type. */
const TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  webm: "audio/webm", ogg: "audio/ogg", opus: "audio/ogg", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav",
  pdf: "application/pdf", zip: "application/zip", txt: "text/plain", log: "text/plain", json: "application/json",
};
export const ACCEPT = Object.keys(TYPES).map((e) => `.${e}`).join(",");

export type FileProblem = "empty_file" | "too_large" | "bad_type";

export function checkFile(name: string, size: number): { mime: string } | { problem: FileProblem } {
  const mime = TYPES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];
  if (!mime) return { problem: "bad_type" };
  if (size === 0) return { problem: "empty_file" };
  if (size > MAX_FILE_BYTES) return { problem: "too_large" };
  return { mime };
}

export const isImage = (mime: string) => mime.startsWith("image/");
export const isAudio = (mime: string) => mime.startsWith("audio/");

export function mergeMessages(current: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const known = new Set(current.map((m) => m.id));
  const fresh = incoming.filter((m) => !known.has(m.id));
  if (!fresh.length) return current;
  return [...current, ...fresh].sort((a, b) => a.id - b.id);
}

export interface Row {
  message: ChatMessage;
  /** First of a run by the same person: shows the face, name and time. */
  head: boolean;
  /** First message of a calendar day. */
  newDay: boolean;
}

const GROUP_SECONDS = 5 * 60;

export function toRows(messages: ChatMessage[]): Row[] {
  return messages.map((message, i) => {
    const prev = messages[i - 1];
    const newDay = !prev || new Date(prev.createdAt * 1000).toDateString() !== new Date(message.createdAt * 1000).toDateString();
    const head = newDay || !prev || prev.mine !== message.mine || prev.from !== message.from || message.replyTo != null || message.createdAt - prev.createdAt > GROUP_SECONDS;
    return { message, head, newDay };
  });
}

export interface ReactionChip {
  emoji: string;
  count: number;
  mine: boolean;
}

export function reactionsByMessage(reactions: ChatReaction[]): Map<number, ReactionChip[]> {
  const out = new Map<number, ReactionChip[]>();
  for (const r of reactions) {
    const chips = out.get(r.messageId) ?? [];
    const chip = chips.find((c) => c.emoji === r.emoji);
    if (chip) {
      chip.count++;
      chip.mine ||= r.mine;
    } else chips.push({ emoji: r.emoji, count: 1, mine: r.mine });
    out.set(r.messageId, chips);
  }
  return out;
}

/** How long to wait before asking again: quick while people are talking, slow in a quiet chat. */
export function pollDelay(idleMs: number): number {
  if (idleMs < 30_000) return 3_000;
  if (idleMs < 3 * 60_000) return 6_000;
  return 10_000;
}

/** Unread first, then who is online, then by name. */
export function sortPeers<T extends { username: string; online: boolean }>(peers: T[], unread: Record<string, number>): T[] {
  return [...peers].sort(
    (a, b) => Number(!!unread[b.username]) - Number(!!unread[a.username]) || Number(b.online) - Number(a.online) || a.username.localeCompare(b.username),
  );
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Loudest sample of each of `bars` slices, scaled so the loudest bar is 1. */
export function peaks(samples: Float32Array, bars: number): number[] {
  const step = Math.max(1, Math.floor(samples.length / bars));
  const out = Array.from({ length: bars }, (_, i) => {
    let max = 0;
    for (let j = i * step; j < Math.min(samples.length, (i + 1) * step); j++) max = Math.max(max, Math.abs(samples[j] ?? 0));
    return max;
  });
  const top = Math.max(...out, 0.001);
  return out.map((v) => v / top);
}
