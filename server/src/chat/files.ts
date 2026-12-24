import type { AuthUser } from "../auth";
import { channelFor } from "../communities/access";
import { channelReplyTo } from "../communities/messages";
import { ApiError, type Env, json, now, parseUsername, rateLimit } from "../util";
import { areFriends, friendOf, hiddenUpTo, KEEP_SECONDS, parseClientId, parseReplyTo, stripControls, TEXT_MAX } from "./common";
import { detectType, safeName } from "./filetypes";
import { settings } from "../settings";
import { filesEnabled, getObject, putObject, removeObjects } from "./storage";

/** What one account may keep stored at once; files expire after 30 days. */
export const USER_QUOTA_BYTES = 200 * 1024 * 1024;
/** Supabase's free plan holds 1 GB; stop before reaching it. */
export const TOTAL_LIMIT_BYTES = 900 * 1024 * 1024;

const tooLarge = (max: number) => new ApiError(413, "too_large", `Files can be up to ${Math.floor(max / (1024 * 1024))} MB.`);

const headerText = (req: Request, name: string): string => {
  try {
    return decodeURIComponent(req.headers.get(name) ?? "");
  } catch {
    throw new ApiError(400, "bad_message", `${name} is not valid.`);
  }
};

/** Where a file goes: who else may open it, the replies it may quote and how its message is written. */
interface Destination {
  peerId: number;
  channelId: number | null;
  replyTo: number | null;
  /** The message an earlier attempt with this client id already left, if any. */
  saved: (clientId: string) => Promise<{ id: number } | null>;
  /** The statements that add the message; they find the attachment by its path. */
  statements: (path: string, caption: string, t: number, clientId: string | null) => D1PreparedStatement[];
}

/** `POST /v1/messages/files?with=&replyTo=&durationMs=&clientId=&retry=` with the raw file as the body. */
export async function upload(req: Request, env: Env, user: AuthUser, url: URL): Promise<Response> {
  return store(req, env, user, url, async () => {
    const other = await friendOf(env, user, parseUsername(url.searchParams.get("with")));
    const replyTo = await parseReplyTo(env, user, other.id, url.searchParams.get("replyTo"));
    return {
      peerId: other.id,
      channelId: null,
      replyTo,
      saved: (clientId) => env.DB.prepare("SELECT id FROM messages WHERE from_id = ? AND to_id = ? AND client_id = ?").bind(user.id, other.id, clientId).first<{ id: number }>(),
      statements: (path, caption, t, clientId) => [
        env.DB.prepare("INSERT INTO messages (from_id, to_id, kind, body, created_at, reply_to, client_id, file_id) SELECT ?, ?, 'file', ?, ?, ?, ?, id FROM attachments WHERE path = ?").bind(user.id, other.id, caption, t, replyTo, clientId, path),
        env.DB.prepare("DELETE FROM chat_typing WHERE from_id = ? AND to_id = ?").bind(user.id, other.id),
      ],
    };
  });
}

/** `POST /v1/channels/:id/files?replyTo=&durationMs=`, same rules and quota. */
export async function uploadToChannel(req: Request, env: Env, user: AuthUser, channelId: number, url: URL): Promise<Response> {
  return store(req, env, user, url, async () => {
    await channelFor(env, user, channelId);
    const replyTo = await channelReplyTo(env, channelId, url.searchParams.get("replyTo"));
    return {
      peerId: user.id,
      channelId,
      replyTo,
      saved: (clientId) => env.DB.prepare("SELECT id FROM channel_messages WHERE channel_id = ? AND from_id = ? AND client_id = ?").bind(channelId, user.id, clientId).first<{ id: number }>(),
      statements: (path, caption, t, clientId) => [
        env.DB.prepare("INSERT INTO channel_messages (channel_id, from_id, kind, body, created_at, reply_to, client_id, file_id) SELECT ?, ?, 'file', ?, ?, ?, ?, id FROM attachments WHERE path = ?").bind(channelId, user.id, caption, t, replyTo, clientId, path),
        env.DB.prepare("DELETE FROM channel_typing WHERE channel_id = ? AND user_id = ?").bind(channelId, user.id),
      ],
    };
  });
}

async function store(req: Request, env: Env, user: AuthUser, url: URL, destination: () => Promise<Destination>): Promise<Response> {
  if (!filesEnabled(env)) throw new ApiError(503, "files_unavailable", "Sending files is not available yet.");
  await rateLimit(env, `file:${user.id}`, 20, 600);
  const to = await destination();
  const clientId = parseClientId(url.searchParams.get("clientId"));
  // A retry of a file that did arrive stores nothing again.
  const saved = clientId && url.searchParams.get("retry") === "1" ? await to.saved(clientId) : null;
  if (saved) return json({ ok: true, id: saved.id }, 201);
  const max = (await settings(env)).limits.maxFileBytes;
  if (Number(req.headers.get("content-length") ?? 0) > max) throw tooLarge(max);
  const caption = stripControls(headerText(req, "x-caption"));
  if (caption.length > TEXT_MAX) throw new ApiError(400, "bad_message", `Message must be 1-${TEXT_MAX} characters.`);
  const duration = Math.round(Number(url.searchParams.get("durationMs") ?? 0));

  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.length > max) throw tooLarge(max);
  if (!bytes.length) throw new ApiError(400, "empty_file", "That file is empty.");
  const type = detectType(req.headers.get("content-type"), bytes);
  const name = safeName(headerText(req, "x-file-name"), type);

  const used = await env.DB.prepare("SELECT COALESCE(SUM(size), 0) + (SELECT COALESCE(SUM(size), 0) FROM shared_chunks) AS total, COALESCE(SUM(CASE WHEN owner_id = ? THEN size END), 0) AS mine FROM attachments").bind(user.id).first<{ total: number; mine: number }>();
  if ((used?.mine ?? 0) + bytes.length > USER_QUOTA_BYTES) throw new ApiError(409, "quota_exceeded", "You reached your file space. Old files free up after 30 days.");
  if ((used?.total ?? 0) + bytes.length > TOTAL_LIMIT_BYTES) throw new ApiError(507, "storage_full", "The file space is full. Try again another day.");

  const path = `${user.id}/${crypto.randomUUID()}.${type.exts[0]}`;
  await putObject(env, path, bytes, type.mime);
  const t = now();
  try {
    const [, message] = await env.DB.batch([
      env.DB.prepare("INSERT INTO attachments (owner_id, peer_id, channel_id, path, name, mime, size, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(user.id, to.peerId, to.channelId, path, name, type.mime, bytes.length, duration > 0 && duration <= 3_600_000 ? duration : null, t),
      ...to.statements(path, caption, t, clientId),
    ]);
    return json({ ok: true, id: message!.meta.last_row_id }, 201);
  } catch (e) {
    await removeObjects(env, [path]).catch(() => undefined);
    throw e;
  }
}

/** The bytes, streamed through the Worker, only to the two people of that conversation while they are friends. */
export async function download(env: Env, user: AuthUser, id: number): Promise<Response> {
  const row = await env.DB.prepare("SELECT owner_id AS owner, peer_id AS peer, channel_id AS channel, path, name, mime, created_at AS createdAt FROM attachments WHERE id = ?")
    .bind(id)
    .first<{ owner: number; peer: number; channel: number | null; path: string; name: string; mime: string; createdAt: number }>();
  const unavailable = () => new ApiError(404, "file_gone", "That file is no longer available.");
  // Someone else's file answers exactly like one that does not exist.
  if (!row) throw unavailable();
  if (row.channel !== null) {
    await channelFor(env, user, row.channel).catch((e) => {
      throw e instanceof ApiError ? unavailable() : e;
    });
  } else {
    if (row.owner !== user.id && row.peer !== user.id) throw unavailable();
    if (row.createdAt <= hiddenUpTo(user)) throw unavailable();
    if (!(await areFriends(env, row.owner, row.peer))) throw new ApiError(403, "not_friends", "You can only message your friends.");
  }
  if (!filesEnabled(env)) throw new ApiError(503, "files_unavailable", "Sending files is not available yet.");
  const res = await getObject(env, row.path);
  return new Response(res.body, {
    headers: {
      "content-type": row.mime,
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=86400",
    },
  });
}

interface Stored {
  id: number;
  path: string;
}

/** Storage first, rows second: if the service is down the rows stay and the next run tries again. */
export async function dropFiles(env: Env, rows: Stored[]): Promise<void> {
  await removeObjects(env, rows.map((r) => r.path));
  const marks = rows.map(() => "?").join(",");
  const ids = rows.map((r) => r.id);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM messages WHERE file_id IN (${marks})`).bind(...ids),
    env.DB.prepare(`DELETE FROM channel_messages WHERE file_id IN (${marks})`).bind(...ids),
    env.DB.prepare(`DELETE FROM attachments WHERE id IN (${marks})`).bind(...ids),
  ]);
}

/** Deletes a leaving account's files, both sent and received. */
export async function purgeUser(env: Env, userId: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM reactions WHERE pair_key LIKE ?1 || ':%' OR pair_key LIKE '%:' || ?1").bind(String(userId)),
    env.DB.prepare("DELETE FROM chat_typing WHERE from_id = ?1 OR to_id = ?1").bind(userId),
  ]);
  if (!filesEnabled(env)) return;
  const { results } = await env.DB.prepare("SELECT id, path FROM attachments WHERE owner_id = ?1 OR peer_id = ?1 LIMIT 80").bind(userId).all<Stored>();
  // A failure here is picked up by the daily cleanup, which removes files of accounts that no longer exist.
  if (results.length) await dropFiles(env, results).catch((e) => console.error("purge failed", e));
}

/** Daily: everything older than 30 days, plus files left behind by deleted accounts. */
export async function cleanup(env: Env): Promise<void> {
  const cutoff = now() - KEEP_SECONDS;
  // D1 allows 100 bound values per query and a free Worker 50 outgoing requests per run.
  for (let batch = 0; batch < 20 && filesEnabled(env); batch++) {
    const { results } = await env.DB.prepare(
      `SELECT id, path FROM attachments WHERE created_at < ?
          OR owner_id NOT IN (SELECT id FROM users) OR peer_id NOT IN (SELECT id FROM users)
          OR (channel_id IS NOT NULL AND channel_id NOT IN (SELECT id FROM channels)) LIMIT 80`,
    )
      .bind(cutoff)
      .all<Stored>();
    if (!results.length) break;
    await dropFiles(env, results);
    if (results.length < 80) break;
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM messages WHERE created_at < ?").bind(cutoff),
    env.DB.prepare("DELETE FROM reactions WHERE message_id NOT IN (SELECT id FROM messages)"),
    env.DB.prepare("DELETE FROM chat_typing WHERE until < ?").bind(now()),
    env.DB.prepare("DELETE FROM channel_messages WHERE created_at < ?").bind(cutoff),
    env.DB.prepare("DELETE FROM channel_typing WHERE until < ?").bind(now()),
  ]);
}
