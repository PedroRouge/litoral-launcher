/**
 * Storage is a temporary mailbox, never an archive: a chunk stays only while somebody linked to the
 * server still lacks it. Replaced, delivered, expired and orphaned chunks are all removed.
 */
import { removeObjects, filesEnabled, WORLDS_BUCKET } from "../chat/storage";
import { type Env, now } from "../util";

/** Undelivered files wait this long; after that the holder of the latest version sends them again. */
export const PENDING_TTL = 7 * 24 * 3600;
/** An upload that never committed. */
const PARTIAL_TTL = 24 * 3600;
const BATCH = 200;

export const objectPath = (sharedId: string, hash: string) => `${sharedId}/${hash}`;

/** Storage first, rows second, so a failure is retried by the next run. */
export async function drop(env: Env, sharedId: string, hashes: string[]): Promise<void> {
  if (!hashes.length || !filesEnabled(env)) return;
  await removeObjects(env, hashes.map((h) => objectPath(sharedId, h)), WORLDS_BUCKET);
  await env.DB.prepare("DELETE FROM shared_chunks WHERE shared_id = ?1 AND hash IN (SELECT value FROM json_each(?2))").bind(sharedId, JSON.stringify(hashes)).run();
}

export async function stored(env: Env, sharedId: string): Promise<Set<string>> {
  const { results } = await env.DB.prepare("SELECT hash FROM shared_chunks WHERE shared_id = ? AND ready = 1").bind(sharedId).all<{ hash: string }>();
  return new Set(results.map((r) => r.hash));
}

/** What each linked person holds. */
export async function holdings(env: Env, sharedId: string): Promise<{ userId: number; have: Set<string> }[]> {
  const { results } = await env.DB.prepare("SELECT user_id AS userId, have FROM shared_members WHERE shared_id = ?").bind(sharedId).all<{ userId: number; have: string }>();
  return results.map((r) => ({ userId: r.userId, have: new Set(JSON.parse(r.have) as string[]) }));
}

/** Removes the delivered chunks: those of the current version that everyone already holds. */
export async function collectDelivered(env: Env, sharedId: string, current: ReadonlyMap<string, number>): Promise<void> {
  const members = await holdings(env, sharedId);
  const done = [...(await stored(env, sharedId))].filter((h) => current.has(h) && members.every((m) => m.have.has(h)));
  await drop(env, sharedId, done);
}

/** Daily: expired deliveries, unfinished uploads and files of deleted servers. */
export async function cleanup(env: Env): Promise<void> {
  if (!filesEnabled(env)) return;
  const t = now();
  const { results } = await env.DB.prepare(
    `SELECT c.shared_id AS id, c.hash AS hash FROM shared_chunks c LEFT JOIN shared_servers s ON s.id = c.shared_id
      WHERE s.id IS NULL OR c.created_at < ?1 OR (c.ready = 0 AND c.created_at < ?2)
         OR (c.created_at < ?2 AND (s.manifest IS NULL OR instr(s.manifest, c.hash) = 0))
      LIMIT ${BATCH}`,
  )
    .bind(t - PENDING_TTL, t - PARTIAL_TTL)
    .all<{ id: string; hash: string }>();
  const bySpace = new Map<string, string[]>();
  for (const r of results) bySpace.set(r.id, [...(bySpace.get(r.id) ?? []), r.hash]);
  for (const [id, hashes] of bySpace) await drop(env, id, hashes);
}
