/** Text channels: the same messages, reactions, replies and typing as a chat between friends. */
import type { AuthUser } from "../auth";
import { clean, KEEP_SECONDS, parseClientId, TEXT_MAX } from "../chat/common";
import { parseEmoji, REACTIONS_PER_MESSAGE, TYPING_SECONDS } from "../chat/signals";
import { filesEnabled } from "../chat/storage";
import { toMessage, type MessageRow } from "../messages";
import { settings } from "../settings";
import { ApiError, type Env, json, now, rateLimit, readJson } from "../util";
import { channelFor } from "./access";

const PAGE = 100;

/** A reply may only quote a message of the same channel. */
export async function channelReplyTo(env: Env, channelId: number, v: unknown): Promise<number | null> {
  if (v == null || v === "") return null;
  const id = Number(v);
  const ok = Number.isSafeInteger(id) && id > 0 ? await env.DB.prepare("SELECT 1 AS ok FROM channel_messages WHERE id = ? AND channel_id = ?").bind(id, channelId).first() : null;
  if (!ok) throw new ApiError(400, "bad_reply", "That message cannot be replied to.");
  return id;
}

export async function send(req: Request, env: Env, user: AuthUser, channelId: number): Promise<Response> {
  // Shared with direct messages: one budget per account, however it is spread.
  await rateLimit(env, `msg:${user.id}`, 60, 60);
  await channelFor(env, user, channelId);
  const body = await readJson(req);
  const text = clean(body.text, TEXT_MAX, "Message");
  const replyTo = await channelReplyTo(env, channelId, body.replyTo);
  const clientId = parseClientId(body.clientId);
  if (clientId && body.retry === true) {
    const saved = await env.DB.prepare("SELECT id FROM channel_messages WHERE channel_id = ? AND from_id = ? AND client_id = ?").bind(channelId, user.id, clientId).first<{ id: number }>();
    if (saved) return json({ ok: true, id: saved.id }, 201);
  }
  const [r] = await env.DB.batch([
    env.DB.prepare("INSERT INTO channel_messages (channel_id, from_id, body, created_at, reply_to, client_id) VALUES (?, ?, ?, ?, ?, ?)").bind(channelId, user.id, text, now(), replyTo, clientId),
    env.DB.prepare("DELETE FROM channel_typing WHERE channel_id = ? AND user_id = ?").bind(channelId, user.id),
  ]);
  return json({ ok: true, id: r!.meta.last_row_id }, 201);
}

interface Row extends MessageRow {
  from: string;
}

/** The newest page on the first call (`after=0`), then only what follows. Reading marks the channel read. */
export async function page(env: Env, user: AuthUser, channelId: number, url: URL): Promise<Response> {
  await channelFor(env, user, channelId);
  const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
  // The three reads in one round trip to the database.
  const [messageRows, reactionRows, typingRows] = await env.DB.batch([
    env.DB.prepare(
      `SELECT m.id AS id, m.from_id AS fromId, u.username AS "from", m.kind AS kind, m.body AS body, m.created_at AS createdAt, m.reply_to AS replyTo, m.client_id AS clientId,
              a.id AS fileId, a.name AS name, a.mime AS mime, a.size AS size, a.duration_ms AS durationMs
         FROM channel_messages m JOIN users u ON u.id = m.from_id LEFT JOIN attachments a ON a.id = m.file_id
        WHERE m.channel_id = ?1 AND m.id > ?2 AND m.created_at >= ?3
        ORDER BY m.id ${after ? "ASC" : "DESC"} LIMIT ${PAGE}`,
    ).bind(channelId, after, now() - KEEP_SECONDS),
    env.DB.prepare("SELECT message_id AS messageId, emoji, user_id AS userId FROM channel_reactions WHERE channel_id = ? ORDER BY created_at DESC LIMIT 500").bind(channelId),
    env.DB.prepare("SELECT u.username AS username FROM channel_typing t JOIN users u ON u.id = t.user_id WHERE t.channel_id = ? AND t.until > ? AND t.user_id != ?").bind(channelId, now(), user.id),
  ]);
  const results = messageRows!.results as unknown as Row[];
  const reactions = reactionRows!.results as unknown as { messageId: number; emoji: string; userId: number }[];
  const typing = typingRows!.results as unknown as { username: string }[];
  if (!after) results.reverse();
  const newest = results.at(-1)?.id;
  if (newest) {
    await env.DB.prepare(
      "INSERT INTO channel_reads (user_id, channel_id, last_id) VALUES (?, ?, ?) ON CONFLICT (user_id, channel_id) DO UPDATE SET last_id = excluded.last_id WHERE channel_reads.last_id < excluded.last_id",
    )
      .bind(user.id, channelId, newest)
      .run();
  }
  return json({
    messages: results.map((m) => ({ ...toMessage(m, user.id), from: m.from })),
    reactions: reactions.reverse().map((r) => ({ messageId: r.messageId, emoji: r.emoji, mine: r.userId === user.id })),
    typing: typing.map((t) => t.username),
    files: filesEnabled(env) && (await settings(env)).features.uploads,
  });
}

export async function react(req: Request, env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await rateLimit(env, `react:${user.id}`, 60, 60);
  await channelFor(env, user, channelId);
  const body = await readJson(req);
  const id = Number(body.id);
  const emoji = parseEmoji(body.emoji);
  const msg = await env.DB.prepare("SELECT 1 AS ok FROM channel_messages WHERE id = ? AND channel_id = ?").bind(id, channelId).first();
  if (!msg) throw new ApiError(404, "not_found", "That message is gone.");
  if (body.on === false) {
    await env.DB.prepare("DELETE FROM channel_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?").bind(id, user.id, emoji).run();
  } else {
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_reactions WHERE message_id = ? AND user_id = ?").bind(id, user.id).first<{ n: number }>();
    if ((n?.n ?? 0) >= REACTIONS_PER_MESSAGE) throw new ApiError(409, "reaction_limit", `Up to ${REACTIONS_PER_MESSAGE} reactions per message.`);
    await env.DB.prepare("INSERT OR IGNORE INTO channel_reactions (message_id, user_id, emoji, channel_id, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, user.id, emoji, channelId, now()).run();
  }
  return json({ ok: true });
}

export async function typing(env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await channelFor(env, user, channelId);
  // Writes only when the mark is about to run out, so repeating the call costs no D1 writes.
  await env.DB.prepare(
    "INSERT INTO channel_typing (channel_id, user_id, until) VALUES (?, ?, ?) ON CONFLICT (channel_id, user_id) DO UPDATE SET until = excluded.until WHERE channel_typing.until < excluded.until - 2",
  )
    .bind(channelId, user.id, now() + TYPING_SECONDS)
    .run();
  return json({ ok: true });
}
