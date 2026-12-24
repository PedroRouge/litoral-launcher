/** The small live parts of a conversation: reactions and "typing…". */
import type { AuthUser } from "../auth";
import { ApiError, type Env, json, now, parseUsername, rateLimit, readJson } from "../util";
import { friendOf, hiddenUpTo, pairKey } from "./common";

/** A single emoji, with skin tone, variation selector or ZWJ parts. */
const EMOJI_RE = /^\p{Extended_Pictographic}(\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*$/u;
export const REACTIONS_PER_MESSAGE = 6;

export function parseEmoji(v: unknown): string {
  const emoji = typeof v === "string" ? v : "";
  if (emoji.length > 16 || !EMOJI_RE.test(emoji)) throw new ApiError(400, "bad_emoji", "Reactions are a single emoji.");
  return emoji;
}
export const TYPING_SECONDS = 6;

export async function react(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `react:${user.id}`, 60, 60);
  const body = await readJson(req);
  const other = await friendOf(env, user, parseUsername(body.username));
  const id = Number(body.id);
  const emoji = parseEmoji(body.emoji);
  const msg = await env.DB.prepare("SELECT 1 AS ok FROM messages WHERE id = ?1 AND ((from_id = ?2 AND to_id = ?3) OR (from_id = ?3 AND to_id = ?2)) AND created_at > ?4").bind(id, user.id, other.id, hiddenUpTo(user)).first();
  if (!msg) throw new ApiError(404, "not_found", "That message is gone.");
  if (body.on === false) {
    await env.DB.prepare("DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?").bind(id, user.id, emoji).run();
  } else {
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM reactions WHERE message_id = ? AND user_id = ?").bind(id, user.id).first<{ n: number }>();
    if ((n?.n ?? 0) >= REACTIONS_PER_MESSAGE) throw new ApiError(409, "reaction_limit", `Up to ${REACTIONS_PER_MESSAGE} reactions per message.`);
    await env.DB.prepare("INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, pair_key, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, user.id, emoji, pairKey(user.id, other.id), now()).run();
  }
  return json({ ok: true });
}

export async function typing(req: Request, env: Env, user: AuthUser): Promise<Response> {
  const other = await friendOf(env, user, parseUsername((await readJson(req)).username));
  // Writes only when the mark is about to run out, so repeating the call costs no D1 writes.
  await env.DB.prepare(
    "INSERT INTO chat_typing (from_id, to_id, until) VALUES (?, ?, ?) ON CONFLICT (from_id, to_id) DO UPDATE SET until = excluded.until WHERE chat_typing.until < excluded.until - 2",
  )
    .bind(user.id, other.id, now() + TYPING_SECONDS)
    .run();
  return json({ ok: true });
}
