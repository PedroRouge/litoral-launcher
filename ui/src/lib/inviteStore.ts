/**
 * The invitation waiting for an answer. It is saved so it survives signing in, creating an account
 * or closing the launcher; only a well-formed code is ever stored or read back.
 */
import { useSyncExternalStore } from "react";
import { codeFromText } from "./inviteCode";

const KEY = "mcl.invite.v1";

function read(): string | null {
  try {
    return codeFromText(window.localStorage.getItem(KEY) ?? "");
  } catch {
    return null;
  }
}

let current = read();
const listeners = new Set<() => void>();

function publish(code: string | null): void {
  current = code;
  try {
    if (code) window.localStorage.setItem(KEY, code);
    else window.localStorage.removeItem(KEY);
  } catch {
    // Kept for this session only.
  }
  listeners.forEach((l) => l());
}

export const inviteStore = {
  /** False when the text holds no invitation. */
  offer(text: string): boolean {
    const code = codeFromText(text);
    if (code) publish(code);
    return code !== null;
  },
  clear: () => publish(null),
};

export function useInviteCode(): string | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
