import type { AuthUser } from "./auth";
import { ApiError, type Env, hashPassword, json, now, parseUsername, readJson } from "./util";

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L: codes get read out loud

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

export function requireAdmin(user: AuthUser): void {
  if (!user.isAdmin) throw new ApiError(403, "forbidden", "Admins only.");
}

export async function createInvites(req: Request, env: Env, user: AuthUser): Promise<Response> {
  requireAdmin(user);
  const body = await readJson(req);
  const count = body.count === undefined ? 1 : Number(body.count);
  const days = body.days === undefined ? 7 : Number(body.days);
  if (!Number.isInteger(count) || count < 1 || count > 20) throw new ApiError(400, "bad_count", "count must be 1-20.");
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new ApiError(400, "bad_days", "days must be 1-90.");
  const t = now();
  const codes = Array.from({ length: count }, randomCode);
  await env.DB.batch(
    codes.map((c) => env.DB.prepare("INSERT INTO invites (code, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(c, user.id, t, t + days * 86400)),
  );
  return json({ codes, expiresAt: t + days * 86400 }, 201);
}

export async function listInvites(env: Env, user: AuthUser): Promise<Response> {
  requireAdmin(user);
  const { results } = await env.DB.prepare(
    `SELECT i.code, i.created_at AS createdAt, i.expires_at AS expiresAt, i.used_at AS usedAt, u.username AS usedBy
       FROM invites i LEFT JOIN users u ON u.id = i.used_by ORDER BY i.created_at DESC LIMIT 100`,
  ).all();
  return json({ invites: results });
}

export async function deleteInvite(env: Env, user: AuthUser, code: string): Promise<Response> {
  requireAdmin(user);
  const r = await env.DB.prepare("DELETE FROM invites WHERE code = ? AND used_by IS NULL").bind(code.toUpperCase()).run();
  if (!r.meta.changes) throw new ApiError(404, "not_found", "No unused invite with that code.");
  return json({ ok: true });
}

export async function listUsers(env: Env, user: AuthUser): Promise<Response> {
  requireAdmin(user);
  const { results } = await env.DB.prepare("SELECT username, email, is_admin AS isAdmin, created_at AS createdAt, last_seen AS lastSeen FROM users ORDER BY username_lower").all();
  return json({ users: results.map((r: any) => ({ ...r, isAdmin: !!r.isAdmin })) });
}

/** No email means no "forgot password" link: the admin sets a temporary one and tells the person. */
export async function resetPassword(env: Env, user: AuthUser, username: string): Promise<Response> {
  requireAdmin(user);
  const target = await env.DB.prepare("SELECT id, username FROM users WHERE username_lower = ?").bind(parseUsername(username).toLowerCase()).first<{ id: number; username: string }>();
  if (!target) throw new ApiError(404, "user_not_found", "No user with that name.");
  const temp = randomCode().replace("-", "").toLowerCase() + "!x";
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(temp), target.id),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(target.id),
  ]);
  return json({ username: target.username, temporaryPassword: temp });
}
