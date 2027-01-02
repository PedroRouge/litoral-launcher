import { now, type Env } from "./util";

/** The longest window any `rateLimit` call uses (register:all, 1 day). A counter older than this can never block anyone. */
const LONGEST_WINDOW = 86400;

/** Rows a single DELETE may remove, and how many rounds one table gets: a backlog cannot exceed D1's per-query limits. */
const CHUNK = 5000;
const MAX_ROUNDS = 40;

/** Deletes `table` rows matching `where` in chunks until none is left (or the round cap is hit; the next day finishes). */
async function purgeInChunks(env: Env, table: string, where: string, value: number): Promise<void> {
  const stmt = env.DB.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ${CHUNK})`).bind(value);
  for (let i = 0; i < MAX_ROUNDS; i++) {
    const r = await stmt.run();
    if ((r.meta.changes ?? 0) < CHUNK) return;
  }
}

/**
 * Daily: rows nobody will read again. Rate-limit counters (their keys can be chosen by a stranger), web sessions and
 * game tokens are only ever looked up while they are valid, so the expired ones are plain dead weight in D1.
 */
export async function purgeExpired(env: Env): Promise<void> {
  const t = now();
  await purgeInChunks(env, "rate_limits", "window_start < ?", t - LONGEST_WINDOW);
  await purgeInChunks(env, "sessions", "expires_at < ?", t);
  await purgeInChunks(env, "ygg_tokens", "expires_at < ?", t);
}
