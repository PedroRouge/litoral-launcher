/** Only one PC may run a shared server: a lock with a heartbeat that expires on its own. */
import type { AuthUser } from "../auth";
import { ApiError, type Env, json, newToken, now, rateLimit, readJson } from "../util";
import { memberOf, type Shared } from "./access";

export const LOCK_TTL = 180;

export async function acquire(env: Env, user: AuthUser, id: string): Promise<Response> {
  await rateLimit(env, `shlock:${user.id}`, 60, 600);
  const s = await memberOf(env, user, id);
  const t = now();
  const token = newToken();
  const r = await env.DB.prepare("UPDATE shared_servers SET lock_user = ?1, lock_token = ?2, lock_until = ?3 WHERE id = ?4 AND (lock_user IS NULL OR lock_until < ?5 OR lock_user = ?1)")
    .bind(user.id, token, t + LOCK_TTL, s.id, t)
    .run();
  if (!r.meta.changes) {
    const holder = await env.DB.prepare("SELECT username FROM users WHERE id = ?").bind(s.lockUser).first<{ username: string }>();
    throw new ApiError(409, "locked", `${holder?.username ?? "Someone else"} has this server running right now.`);
  }
  return json({ token, ttl: LOCK_TTL, version: s.version });
}

/** A lock that expired but that nobody else took is simply renewed. */
export async function beat(req: Request, env: Env, user: AuthUser, id: string): Promise<Response> {
  await memberOf(env, user, id);
  const { token } = await readJson(req);
  const r = await env.DB.prepare("UPDATE shared_servers SET lock_until = ? WHERE id = ? AND lock_user = ? AND lock_token = ?")
    .bind(now() + LOCK_TTL, id, user.id, String(token))
    .run();
  if (!r.meta.changes) throw lost();
  return json({ ok: true });
}

export async function release(req: Request, env: Env, user: AuthUser, id: string): Promise<Response> {
  const { token } = await readJson(req);
  await env.DB.prepare("UPDATE shared_servers SET lock_user = NULL, lock_token = NULL, lock_until = 0 WHERE id = ? AND lock_user = ? AND lock_token = ?")
    .bind(id, user.id, String(token))
    .run();
  return json({ ok: true });
}

const lost = () => new ApiError(409, "lock_lost", "Someone else took over this server.");

export function requireLock(s: Shared, user: AuthUser, token: unknown): void {
  if (s.lockUser !== user.id || !s.lockToken || s.lockToken !== token) throw lost();
}
