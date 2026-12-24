import type { AuthUser } from "../auth";
import { ApiError, type Env } from "../util";

export const KEEP_SECONDS = 30 * 24 * 3600;
export const TEXT_MAX = 500;

export interface Peer {
  id: number;
  username: string;
}

export const pairKey = (a: number, b: number) => `${Math.min(a, b)}:${Math.max(a, b)}`;

export const stripControls = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();

export const clean = (v: unknown, max: number, what: string): string => {
  if (typeof v !== "string") throw new ApiError(400, "bad_message", `${what} must be text.`);
  const t = stripControls(v);
  if (!t || t.length > max) throw new ApiError(400, "bad_message", `${what} must be 1-${max} characters.`);
  return t;
};

/** The sender's own id for a message; anything odd is ignored. */
export const parseClientId = (v: unknown): string | null => (typeof v === "string" && /^[A-Za-z0-9-]{8,40}$/.test(v) ? v : null);

export async function areFriends(env: Env, a: number, b: number): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS ok FROM friendships WHERE pair_key = ? AND status = 'accepted'").bind(pairKey(a, b)).first());
}

export async function friendOf(env: Env, user: AuthUser, username: string): Promise<Peer> {
  const other = await env.DB.prepare("SELECT id, username FROM users WHERE username_lower = ?").bind(username.toLowerCase()).first<Peer>();
  if (!other) throw new ApiError(404, "user_not_found", "No user with that name.");
  if (!(await areFriends(env, user.id, other.id))) throw new ApiError(403, "not_friends", "You can only message your friends.");
  return other;
}

/**
 * Private messages and files sent up to this moment are hidden from this account: whoever reset its
 * password must not read them. The other person keeps seeing everything.
 */
export const hiddenUpTo = (user: AuthUser): number => user.passwordResetAt ?? 0;

/** A reply may only quote a message of the same conversation. */
export async function parseReplyTo(env: Env, user: AuthUser, peerId: number, v: unknown): Promise<number | null> {
  if (v == null || v === "") return null;
  const id = Number(v);
  const ok =
    Number.isSafeInteger(id) && id > 0
      ? await env.DB.prepare("SELECT 1 AS ok FROM messages WHERE id = ?1 AND ((from_id = ?2 AND to_id = ?3) OR (from_id = ?3 AND to_id = ?2)) AND created_at > ?4").bind(id, user.id, peerId, hiddenUpTo(user)).first()
      : null;
  if (!ok) throw new ApiError(400, "bad_reply", "That message cannot be replied to.");
  return id;
}
