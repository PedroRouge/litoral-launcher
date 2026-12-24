/** Moving a version from one PC to the others, one chunk at a time. */
import type { AuthUser } from "../auth";
import { filesEnabled, getObject, putObject, WORLDS_BUCKET } from "../chat/storage";
import { settings } from "../settings";
import { ApiError, type Env, json, now, rateLimit, readJson, sha256Hex } from "../util";
import { memberOf, type Shared } from "./access";
import { requireLock } from "./lease";
import { collectDelivered, drop, holdings, objectPath, stored } from "./mailbox";
import { CHUNK_MAX_BYTES, chunksOf, isHash, type Manifest, MANIFEST_MAX_CHARS, parseManifest, sum } from "./manifest";

/** Waiting files of every shared server together. */
export const WORLDS_TOTAL_BYTES = 500 * 1024 * 1024;
/** Chat files and waiting files together: the free plan holds 1 GB, shared with another project. */
const STORAGE_TOTAL_BYTES = 850 * 1024 * 1024;
/** Downloads of shared servers per month, out of 5 GB shared with everything else. */
export const EGRESS_MONTH_BYTES = 3 * 1024 * 1024 * 1024;
/** One account alone cannot use up everybody's month. */
export const EGRESS_USER_BYTES = 1024 * 1024 * 1024;

export const month = () => new Date().toISOString().slice(0, 7);
const current = (s: Shared): Map<string, number> => (s.manifest ? chunksOf(JSON.parse(s.manifest) as Manifest) : new Map());

function enabled(env: Env): void {
  if (!filesEnabled(env)) throw new ApiError(503, "files_unavailable", "Sharing servers is not available yet.");
}

async function limits(env: Env): Promise<{ worlds: number; chat: number }> {
  const row = await env.DB.prepare("SELECT (SELECT COALESCE(SUM(size), 0) FROM shared_chunks) AS worlds, (SELECT COALESCE(SUM(size), 0) FROM attachments) AS chat").first<{ worlds: number; chat: number }>();
  return row ?? { worlds: 0, chat: 0 };
}

async function checkRoom(env: Env, extra: number): Promise<void> {
  const used = await limits(env);
  if (used.worlds + extra > WORLDS_TOTAL_BYTES || used.worlds + used.chat + extra > STORAGE_TOTAL_BYTES) {
    throw new ApiError(507, "storage_full", "There is no room in the shared space right now. Ask your friends to download what is waiting, or try again in a few days.");
  }
}

async function checkSize(env: Env, size: number): Promise<void> {
  const max = (await settings(env)).limits.maxWorldBytes;
  if (size > max) throw new ApiError(413, "world_too_big", `This server is larger than the sharing limit (${Math.floor(max / (1024 * 1024))} MB compressed).`);
}

/**
 * Counts the space before the bytes are sent, in one statement, so parallel uploads cannot all see
 * the same free room. Returns whether this call created the row.
 */
async function reserve(env: Env, id: string, hash: string, size: number): Promise<boolean> {
  const again = await env.DB.prepare("UPDATE shared_chunks SET created_at = ? WHERE shared_id = ? AND hash = ?").bind(now(), id, hash).run();
  if (again.meta.changes) return false;
  const r = await env.DB.prepare(
    `INSERT INTO shared_chunks (shared_id, hash, size, created_at, ready)
     SELECT ?1, ?2, ?3, ?4, 0
      WHERE (SELECT COALESCE(SUM(size), 0) FROM shared_chunks) + ?3 <= ?5
        AND (SELECT COALESCE(SUM(size), 0) FROM shared_chunks) + (SELECT COALESCE(SUM(size), 0) FROM attachments) + ?3 <= ?6
        AND (SELECT COALESCE(SUM(size), 0) FROM shared_chunks WHERE shared_id = ?1) + ?3 <= ?7
     ON CONFLICT (shared_id, hash) DO UPDATE SET created_at = excluded.created_at`,
  )
    // Per server: room for the pending version plus the one replacing it.
    .bind(id, hash, size, now(), WORLDS_TOTAL_BYTES, STORAGE_TOTAL_BYTES, (await settings(env)).limits.maxWorldBytes * 1.5)
    .run();
  if (!r.meta.changes) throw new ApiError(507, "storage_full", "There is no room in the shared space right now.");
  return true;
}

export async function manifest(env: Env, user: AuthUser, id: string): Promise<Response> {
  const s = await memberOf(env, user, id);
  const by = s.updatedBy ? await env.DB.prepare("SELECT username FROM users WHERE id = ?").bind(s.updatedBy).first<{ username: string }>() : null;
  return json({ version: s.version, manifest: s.manifest ? JSON.parse(s.manifest) : null, available: [...(await stored(env, id))], updatedBy: by?.username ?? null, mine: s.updatedBy === user.id });
}

/** A PC says which chunks of the current version it holds, after verifying them. Delivered files are removed. */
export async function have(req: Request, env: Env, user: AuthUser, id: string): Promise<Response> {
  const s = await memberOf(env, user, id);
  const body = await readJson(req, MANIFEST_MAX_CHARS);
  if (body.version !== s.version) throw new ApiError(409, "version_changed", "A newer version appeared. Try again.");
  if (!Array.isArray(body.chunks)) throw new ApiError(400, "bad_request", "chunks is missing.");
  const live = current(s);
  const held = [...new Set(body.chunks.filter((h): h is string => isHash(h) && live.has(h)))];
  await env.DB.prepare("UPDATE shared_members SET have = ?, have_version = ? WHERE shared_id = ? AND user_id = ?")
    .bind(JSON.stringify(held), held.length === live.size ? s.version : 0, id, user.id)
    .run();
  await collectDelivered(env, id, live);
  return json({ ok: true });
}

/** Which chunks of this list somebody else still needs and storage does not have. */
export async function plan(req: Request, env: Env, user: AuthUser, id: string): Promise<Response> {
  enabled(env);
  await rateLimit(env, `shplan:${user.id}`, 60, 600);
  const s = await memberOf(env, user, id);
  const body = await readJson(req, MANIFEST_MAX_CHARS);
  requireLock(s, user, body.token);
  const next = chunksOf(parseManifest(body.manifest));
  await checkSize(env, sum(next.values()));
  const inStorage = await stored(env, id);
  const others = (await holdings(env, id)).filter((m) => m.userId !== user.id);
  const missing = [...next.keys()].filter((h) => !inStorage.has(h) && others.some((m) => !m.have.has(h)));
  const bytes = sum(missing.map((h) => next.get(h)!));
  await checkRoom(env, bytes);
  return json({ missing, bytes });
}

export async function putChunk(req: Request, env: Env, user: AuthUser, id: string, hash: string): Promise<Response> {
  enabled(env);
  await rateLimit(env, `shput:${user.id}`, 1500, 3600);
  const s = await memberOf(env, user, id);
  requireLock(s, user, req.headers.get("x-lock-token"));
  const tooBig = () => new ApiError(413, "too_large", "A piece of the upload is too large.");
  if (Number(req.headers.get("content-length") ?? 0) > CHUNK_MAX_BYTES) throw tooBig();
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (!bytes.length || bytes.length > CHUNK_MAX_BYTES) throw tooBig();
  if ((await sha256Hex(bytes)) !== hash) throw new ApiError(400, "bad_hash", "A piece arrived damaged.");
  const created = await reserve(env, id, hash, bytes.length);
  try {
    await putObject(env, objectPath(id, hash), bytes, "application/octet-stream", WORLDS_BUCKET);
  } catch (e) {
    if (created) await env.DB.prepare("DELETE FROM shared_chunks WHERE shared_id = ? AND hash = ? AND ready = 0").bind(id, hash).run();
    throw e;
  }
  await env.DB.prepare("UPDATE shared_chunks SET ready = 1 WHERE shared_id = ? AND hash = ?").bind(id, hash).run();
  return json({ ok: true }, 201);
}

export async function getChunk(env: Env, user: AuthUser, id: string, hash: string): Promise<Response> {
  enabled(env);
  await rateLimit(env, `shget:${user.id}`, 1500, 3600);
  await memberOf(env, user, id);
  const row = await env.DB.prepare("SELECT size FROM shared_chunks WHERE shared_id = ? AND hash = ? AND ready = 1").bind(id, hash).first<{ size: number }>();
  if (!row) throw new ApiError(410, "not_waiting", "Those files are no longer waiting. Ask your friend to send them again.");
  const taken = await env.DB.prepare(
    `INSERT INTO shared_egress (month, user_id, bytes)
     SELECT ?1, ?2, ?3
      WHERE (SELECT COALESCE(SUM(bytes), 0) FROM shared_egress WHERE month = ?1) + ?3 <= ?4
        AND COALESCE((SELECT bytes FROM shared_egress WHERE month = ?1 AND user_id = ?2), 0) + ?3 <= ?5
     ON CONFLICT (month, user_id) DO UPDATE SET bytes = bytes + ?3`,
  )
    .bind(month(), user.id, row.size, EGRESS_MONTH_BYTES, EGRESS_USER_BYTES)
    .run();
  if (!taken.meta.changes) throw new ApiError(429, "monthly_limit", "This month's download allowance for shared servers is used up.");
  let res: Response;
  try {
    res = await getObject(env, objectPath(id, hash), WORLDS_BUCKET);
  } catch (e) {
    await env.DB.prepare("UPDATE shared_egress SET bytes = bytes - ? WHERE month = ? AND user_id = ?").bind(row.size, month(), user.id).run();
    throw e;
  }
  return new Response(res.body, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
}

/** Publishes a new version. Refused unless it was built on the current one. */
export async function commit(req: Request, env: Env, user: AuthUser, id: string): Promise<Response> {
  const s = await memberOf(env, user, id);
  const body = await readJson(req, MANIFEST_MAX_CHARS + 1000);
  requireLock(s, user, body.token);
  if (body.base !== s.version) throw new ApiError(409, "version_changed", "A newer version of this server exists.");
  const m = parseManifest(body.manifest);
  const next = chunksOf(m);
  const size = sum(next.values());
  await checkSize(env, size);
  const inStorage = await stored(env, id);
  const others = (await holdings(env, id)).filter((x) => x.userId !== user.id);
  if ([...next.keys()].some((h) => !inStorage.has(h) && others.some((x) => !x.have.has(h)))) {
    throw new ApiError(409, "incomplete", "The upload is not complete. Try again.");
  }
  const text = JSON.stringify(m);
  const unchanged = text === s.manifest;
  const version = unchanged ? s.version : s.version + 1;
  const r = await env.DB.prepare("UPDATE shared_servers SET manifest = ?, size = ?, version = ?, updated_by = ?, updated_at = ? WHERE id = ? AND version = ? AND lock_token = ?")
    .bind(text, size, version, unchanged ? s.updatedBy : user.id, now(), id, s.version, s.lockToken)
    .run();
  if (!r.meta.changes) throw new ApiError(409, "version_changed", "A newer version of this server exists.");
  await env.DB.prepare("UPDATE shared_members SET have = ?, have_version = ? WHERE shared_id = ? AND user_id = ?").bind(JSON.stringify([...next.keys()]), version, id, user.id).run();
  // Replaced pieces are not needed by anyone any more.
  await drop(env, id, [...inStorage].filter((h) => !next.has(h)));
  await collectDelivered(env, id, next);
  return json({ version, waiting: others.length });
}

export { current };
