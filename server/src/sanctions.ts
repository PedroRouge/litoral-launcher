/** Suspensions and bans: how they are told to the sanctioned person, and how they end what is running. */
import { forget as leaveCall } from "./calls";
import { ApiError, type Env, now } from "./util";
import { forget as leaveVoice } from "./voice/rooms";

export interface Blockable {
  blockedUntil?: number | null;
  blockedReason?: string | null;
}

/** The columns every sign-in query selects along with the user, so checking costs nothing extra. */
export const BLOCK_COLUMNS = "u.blocked_until AS blockedUntil, u.blocked_reason AS blockedReason";

/** A password set by an admin: how long it works. */
export const TEMP_PASSWORD_SECONDS = 24 * 3600;

export interface Resettable {
  tempUntil?: number | null;
}

export const PASSWORD_COLUMNS = "u.temp_password_until AS tempUntil, u.password_reset_at AS passwordResetAt";

export function requireUnexpired(u: Resettable): void {
  if (u.tempUntil != null && u.tempUntil <= now()) {
    throw new ApiError(403, "temp_password_expired", "That temporary password expired. Ask an administrator for a new one.");
  }
}

export const isBlocked = (u: Blockable): boolean => u.blockedUntil != null && (u.blockedUntil === 0 || u.blockedUntil > now());

export const blockedMessage = (u: Blockable): string => {
  const until = u.blockedUntil ? `suspended until ${new Date(u.blockedUntil * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC` : "banned";
  return `This account is ${until}. Reason: ${u.blockedReason ?? "not given"}`;
};

export function requireNotBlocked(u: Blockable): void {
  if (!isBlocked(u)) return;
  throw new ApiError(403, u.blockedUntil ? "account_suspended" : "account_banned", blockedMessage(u), { reason: u.blockedReason ?? null, until: u.blockedUntil || null });
}

/**
 * Takes someone out of everything live: calls, voice channels, hosting offers, invitations they sent and the
 * lock of a shared server. A relayed room gets a new name (or the call ends), so a pass already handed out
 * leads nowhere.
 */
export async function disconnect(env: Env, userId: number): Promise<void> {
  const call = await env.DB.prepare("SELECT c.id AS id FROM call_members m JOIN calls c ON c.id = m.call_id WHERE m.user_id = ? AND c.sfu = 1").bind(userId).first<{ id: number }>();
  const room = await env.DB.prepare("SELECT channel_id AS id FROM voice_members WHERE user_id = ?").bind(userId).first<{ id: number }>();
  await leaveCall(env, userId);
  await leaveVoice(env, userId);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM calls WHERE id = ?").bind(call?.id ?? 0),
    env.DB.prepare("UPDATE voice_channels SET epoch = epoch + 1 WHERE id = ? AND sfu = 1").bind(room?.id ?? 0),
    env.DB.prepare("DELETE FROM presence_join WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM game_invites WHERE from_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM community_members WHERE state = 'invited' AND invited_by = ?").bind(userId),
    env.DB.prepare("DELETE FROM ygg_joins WHERE user_id = ?").bind(userId),
    env.DB.prepare("UPDATE shared_servers SET lock_user = NULL, lock_token = NULL, lock_until = 0 WHERE lock_user = ?").bind(userId),
    env.DB.prepare("UPDATE users SET last_seen = 0 WHERE id = ?").bind(userId),
  ]);
}

/** Every sign-in of the account, website and launcher alike. */
export const sessionStatements = (env: Env, userId: number) => [
  env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
  env.DB.prepare("DELETE FROM ygg_tokens WHERE user_id = ?").bind(userId),
  env.DB.prepare("DELETE FROM ygg_joins WHERE user_id = ?").bind(userId),
];

/** Daily: a suspension that ran out leaves no reason behind. */
export async function cleanup(env: Env): Promise<void> {
  await env.DB.prepare("UPDATE users SET blocked_until = NULL, blocked_reason = NULL WHERE blocked_until > 0 AND blocked_until <= ?").bind(now()).run();
}
