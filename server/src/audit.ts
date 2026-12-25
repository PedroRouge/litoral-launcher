import type { Env } from "./util";
import { now } from "./util";

export const AUDIT_KEEP_SECONDS = 180 * 24 * 3600;

/** `detail` is a short technical note (a duration, a switch): never text a person wrote. */
export async function audit(env: Env, actorId: number, action: string, target: { type: "user" | "community" | "news" | "report"; id: number } | null = null, detail: string | null = null): Promise<void> {
  await env.DB.prepare("INSERT INTO admin_audit (at, actor_id, action, target_type, target_id, detail) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(now(), actorId, action, target?.type ?? null, target?.id ?? null, detail)
    .run();
}

export async function list(env: Env, before: number) {
  const { results } = await env.DB.prepare(
    `SELECT a.id AS id, a.at AS at, actor.username AS actor, a.action AS action, a.target_type AS targetType, a.target_id AS targetId, t.username AS targetUser, a.detail AS detail
       FROM admin_audit a LEFT JOIN users actor ON actor.id = a.actor_id LEFT JOIN users t ON a.target_type = 'user' AND t.id = a.target_id
      WHERE (?1 = 0 OR a.id < ?1) ORDER BY a.id DESC LIMIT 100`,
  )
    .bind(before)
    .all();
  return results;
}

export async function cleanup(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM admin_audit WHERE at < ?").bind(now() - AUDIT_KEEP_SECONDS).run();
}
