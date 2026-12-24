/**
 * Being in a voice channel: no ringing, several people at once. Like calls, the audio is direct between
 * players and the server only says who is in and relays offers and answers, until the room needs the relay.
 */
import type { AuthUser } from "../auth";
import { throttle } from "../calls";
import { pass, relayConfigured } from "../livekit";
import { readSignal } from "../signal";
import { ApiError, type Env, json, now, rateLimit } from "../util";
import { voiceFor } from "./channels";

/** Above this many the direct mesh is too heavy and the room goes to the relay. */
export const MESH_MAX = 8;
export const ROOM_MAX = 25;
/** A member who stops asking (closed, crashed, offline) is out after this. */
export const STALE_SECONDS = 40;
const SEEN_EVERY = 10;

const channelGone = () => new ApiError(404, "channel_gone", "That channel is not available.");
const notIn = () => new ApiError(404, "call_ended", "You are not in that voice channel.");

/** Takes a person out of whatever voice channel they are in. */
const drop = (env: Env, userId: number) =>
  env.DB.batch([
    env.DB.prepare("DELETE FROM voice_members WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM voice_signals WHERE from_id = ?1 OR to_id = ?1").bind(userId),
  ]);

async function purgeStale(env: Env, channelId: number): Promise<void> {
  const limit = now() - STALE_SECONDS;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM voice_signals WHERE channel_id = ?1 AND from_id IN (SELECT user_id FROM voice_members WHERE channel_id = ?1 AND seen_at < ?2)").bind(channelId, limit),
    env.DB.prepare("DELETE FROM voice_members WHERE channel_id = ? AND seen_at < ?").bind(channelId, limit),
  ]);
}

async function inRoom(env: Env, userId: number, channelId: number): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS ok FROM voice_members WHERE user_id = ? AND channel_id = ?").bind(userId, channelId).first());
}

export async function join(env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await rateLimit(env, `vjoin:${user.id}`, 30, 60);
  const channel = await voiceFor(env, user.id, channelId);
  if (!channel) throw channelGone();
  await drop(env, user.id);
  await purgeStale(env, channelId);
  const t = now();
  // The last one out left the relay on: an empty room starts direct again.
  await env.DB.prepare("UPDATE voice_channels SET sfu = 0 WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM voice_members WHERE channel_id = ?1)").bind(channelId).run();
  const max = relayConfigured(env) ? ROOM_MAX : MESH_MAX;
  const added = await env.DB.prepare(
    "INSERT OR IGNORE INTO voice_members (user_id, channel_id, joined_at, seen_at) SELECT ?1, ?2, ?3, ?3 WHERE (SELECT COUNT(*) FROM voice_members WHERE channel_id = ?2) < ?4",
  )
    .bind(user.id, channelId, t, max)
    .run();
  if (!added.meta.changes) throw new ApiError(409, "room_full", `A voice channel holds up to ${max} people.`);
  await env.DB.prepare("UPDATE voice_channels SET sfu = 1 WHERE id = ?1 AND (SELECT COUNT(*) FROM voice_members WHERE channel_id = ?1) > ?2").bind(channelId, MESH_MAX).run();
  return json({ ok: true }, 201);
}

export async function leave(env: Env, user: AuthUser, channelId: number): Promise<Response> {
  if (await inRoom(env, user.id, channelId)) await drop(env, user.id);
  return json({ ok: true });
}

/** Same shape as the poll of a call. `call` is null once out: left, expelled or channel deleted. */
export async function poll(env: Env, user: AuthUser, channelId: number, url: URL): Promise<Response> {
  throttle(user.id);
  const none = () => json({ call: null, signals: [] });
  const channel = await voiceFor(env, user.id, channelId);
  const me = await env.DB.prepare("SELECT joined_at AS joinedAt, seen_at AS seenAt FROM voice_members WHERE user_id = ? AND channel_id = ?")
    .bind(user.id, channelId)
    .first<{ joinedAt: number; seenAt: number }>();
  if (!me) return none();
  const t = now();
  if (!channel || t - me.seenAt > STALE_SECONDS) {
    await drop(env, user.id);
    return none();
  }
  if (t - me.seenAt >= SEEN_EVERY) {
    await env.DB.prepare("UPDATE voice_members SET seen_at = ? WHERE user_id = ?").bind(t, user.id).run();
    await purgeStale(env, channelId);
  }
  const members = await env.DB.prepare(
    "SELECT u.username AS username, m.joined_at AS joinedAt FROM voice_members m JOIN users u ON u.id = m.user_id WHERE m.channel_id = ? AND m.user_id <> ? AND m.seen_at >= ? ORDER BY u.username_lower",
  )
    .bind(channelId, user.id, t - STALE_SECONDS)
    .all<{ username: string; joinedAt: number }>();

  const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
  if (after) await env.DB.prepare("DELETE FROM voice_signals WHERE to_id = ? AND id <= ?").bind(user.id, after).run();
  const signals = await env.DB.prepare(
    "SELECT s.id AS id, u.username AS sender, s.kind AS kind, s.body AS sdp FROM voice_signals s JOIN users u ON u.id = s.from_id WHERE s.to_id = ? AND s.id > ? AND s.channel_id = ? ORDER BY s.id LIMIT 8",
  )
    .bind(user.id, after, channelId)
    .all<{ id: number; sender: string; kind: string; sdp: string }>();
  return json({
    now: t,
    call: {
      id: channelId,
      state: "joined",
      from: "",
      joinedAt: me.joinedAt,
      sfu: !!channel.sfu,
      epoch: channel.epoch,
      members: members.results.map((m) => ({ ...m, state: "joined" })),
    },
    signals: signals.results.map((s) => ({ id: s.id, from: s.sender, kind: s.kind, sdp: s.sdp })),
  });
}

export async function signal(req: Request, env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await rateLimit(env, `vsig:${user.id}`, 120, 60);
  const { kind, sdp, to } = await readSignal(req);
  if (!(await voiceFor(env, user.id, channelId))) throw channelGone();
  const other = await env.DB.prepare("SELECT u.id AS id FROM voice_members m JOIN users u ON u.id = m.user_id WHERE m.channel_id = ? AND u.username_lower = ?")
    .bind(channelId, to.toLowerCase())
    .first<{ id: number }>();
  if (!other || other.id === user.id || !(await inRoom(env, user.id, channelId))) throw notIn();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM voice_signals WHERE from_id = ? AND to_id = ? AND kind = ?").bind(user.id, other.id, kind),
    env.DB.prepare("INSERT INTO voice_signals (channel_id, from_id, to_id, kind, body) VALUES (?, ?, ?, ?, ?)").bind(channelId, user.id, other.id, kind, sdp),
  ]);
  return json({ ok: true }, 201);
}

/** Someone could not connect directly: the whole room moves to the relay, if there is one. */
export async function escalate(env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await rateLimit(env, `vrelay:${user.id}`, 20, 60);
  if (!(await voiceFor(env, user.id, channelId)) || !(await inRoom(env, user.id, channelId))) throw notIn();
  if (!relayConfigured(env)) return json({ sfu: false });
  await env.DB.prepare("UPDATE voice_channels SET sfu = 1 WHERE id = ?").bind(channelId).run();
  return json({ sfu: true });
}

export async function token(env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await rateLimit(env, `lktoken:${user.id}`, 12, 60);
  const channel = await voiceFor(env, user.id, channelId);
  if (!channel || !(await inRoom(env, user.id, channelId))) throw notIn();
  if (!channel.sfu) throw new ApiError(409, "relay_not_needed", "This channel connects directly.");
  return json(await pass(env, `voice-${channelId}-${channel.epoch}`, user.username));
}

/**
 * Expelled or left the community: out of its voice channels, and the relay room they were in is renamed so
 * the pass they already have leads nowhere.
 */
export async function expel(env: Env, communityId: number, userId: number): Promise<void> {
  const inside = await env.DB.prepare("SELECT v.id AS id FROM voice_members m JOIN voice_channels v ON v.id = m.channel_id WHERE m.user_id = ? AND v.community_id = ?")
    .bind(userId, communityId)
    .first<{ id: number }>();
  if (!inside) return;
  await drop(env, userId);
  await env.DB.prepare("UPDATE voice_channels SET epoch = epoch + 1 WHERE id = ?").bind(inside.id).run();
}

/** Daily: rows of rooms nobody is polling any more. */
export async function cleanup(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM voice_members WHERE seen_at < ?").bind(now() - STALE_SECONDS),
    env.DB.prepare("DELETE FROM voice_signals WHERE from_id NOT IN (SELECT user_id FROM voice_members)"),
  ]);
}
