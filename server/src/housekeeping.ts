import { now, type Env } from "./util";

/** The longest window any `rateLimit` call uses (register:all, 1 day). A counter older than this can never block anyone. */
const LONGEST_WINDOW = 86400;

/**
 * Daily: rows nobody will read again. Rate-limit counters (their keys can be chosen by a stranger), web sessions and
 * game tokens are only ever looked up while they are valid, so the expired ones are plain dead weight in D1.
 */
export async function purgeExpired(env: Env): Promise<void> {
  const t = now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(t - LONGEST_WINDOW),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(t),
    env.DB.prepare("DELETE FROM ygg_tokens WHERE expires_at < ?").bind(t),
  ]);
}
