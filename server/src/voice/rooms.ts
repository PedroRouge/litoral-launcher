/**
 * Being in a voice channel: no ringing, several people at once. Like calls, the audio is direct between
 * players and the server only says who is in and relays offers and answers, until the room needs the relay.
 */
import type { AuthUser } from "../auth";
import { throttle } from "../calls";
import { evict, pass, relayConfigured, voiceRoom } from "../livekit";
import { readSignal } from "../signal";
import { ApiError, type Env, json, now, rateLimit, readJson } from "../util";
import { voiceFor } from "./channels";

/** Above this many the direct mesh is too heavy and the room goes to the relay. */
export const MESH_MAX = 8;
export const ROOM_MAX = 25;
/** A member who stops asking (closed, crashed, offline) is out after this. */
export const STALE_SECONDS = 40;
const SEEN_EVERY = 10;

const channelGone = () => new ApiError(404, "channel_gone", "That channel is not available.");
const notIn = () => new ApiError(404, "call_ended", "You are not in that voice channel.");

/**
 * Takes people out: their rows, and their connection to the relay room if the channel is on the relay.
 * `where` is one of the fixed conditions below, never text from a request.
 */
async function remove(env: Env, where: "m.user_id = ?" | "v.id = ? AND m.seen_at < ?" | "m.seen_at < ?" | "v.id = ?" | "v.community_id = ?", ...values: number[]): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT m.user_id AS userId, u.username AS username, v.id AS channel, v.epoch AS epoch, v.sfu AS sfu
       FROM voice_members m JOIN voice_channels v ON v.id = m.channel_id JOIN users u ON u.id = m.user_id WHERE ${where} LIMIT 40`,
  )
    .bind(...values)
    .all<{ userId: number; username: string; channel: number; epoch: number; sfu: number }>();
  if (!results.length) return;
  await env.DB.batch(
    results.flatMap((m) => [
      env.DB.prepare("DELETE FROM voice_signals WHERE channel_id = ?1 AND (from_id = ?2 OR to_id = ?2)").bind(m.channel, m.userId),
      env.DB.prepare("DELETE FROM voice_members WHERE user_id = ? AND channel_id = ?").bind(m.userId, m.channel),
    ]),
  );
  await Promise.all(results.filter((m) => m.sfu).map((m) => evict(env, voiceRoom(m.channel, m.epoch), m.username)));
}

const drop = (env: Env, userId: number) => remove(env, "m.user_id = ?", userId);
const purgeStale = (env: Env, channelId: number) => remove(env, "v.id = ? AND m.seen_at < ?", channelId, now() - STALE_SECONDS);

/** Before a channel or a community is deleted. */
export const emptyChannel = (env: Env, channelId: number) => remove(env, "v.id = ?", channelId);
export const emptyCommunity = (env: Env, communityId: number) => remove(env, "v.community_id = ?", communityId);
/** Leaving for good (account deleted). */
export const forget = drop;

async function inRoom(env: Env, userId: number, channelId: number): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS ok FROM voice_members WHERE user_id = ? AND channel_id = ?").bind(userId, channelId).first());
}

export async function join(req: Request, env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await rateLimit(env, `vjoin:${user.id}`, 30, 60);
  const relay = (await readJson(req)).relay === true ? 1 : 0;
  const channel = await voiceFor(env, user.id, channelId);
  if (!channel) throw channelGone();
  await drop(env, user.id);
  await purgeStale(env, channelId);
  const t = now();
  // The last one out left the relay on: an empty room starts direct again, and its clock starts now.
  await env.DB.prepare("UPDATE voice_channels SET sfu = 0, active_since = ?2 WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM voice_members WHERE channel_id = ?1)").bind(channelId, t).run();
  const max = relayConfigured(env) ? ROOM_MAX : MESH_MAX;
  // Membership is part of the insert: someone expelled a moment ago cannot slip back in. Going above the
  // mesh, or into a relayed room, needs a launcher that can use the relay (mine and everyone's).
  const added = await env.DB.prepare(
    `INSERT OR IGNORE INTO voice_members (user_id, channel_id, joined_at, seen_at, relay)
     SELECT ?1, ?2, ?3, ?3, ?5
      WHERE EXISTS (SELECT 1 FROM voice_channels v JOIN community_members c ON c.community_id = v.community_id WHERE v.id = ?2 AND c.user_id = ?1 AND c.state = 'member')
        AND (?5 = 1 OR (SELECT sfu FROM voice_channels WHERE id = ?2) = 0)
        AND (SELECT COUNT(*) FROM voice_members WHERE channel_id = ?2) <
            CASE WHEN ?5 = 1 AND NOT EXISTS (SELECT 1 FROM voice_members WHERE channel_id = ?2 AND relay = 0) THEN ?4 ELSE ?6 END`,
  )
    .bind(user.id, channelId, t, max, relay, MESH_MAX)
    .run();
  if (!added.meta.changes) {
    const now_ = await voiceFor(env, user.id, channelId);
    if (!now_) throw channelGone();
    if (now_.sfu && !relay) throw new ApiError(409, "update_required", "This channel uses the relay server. Update Litoral Launcher to join it.");
    throw new ApiError(409, "room_full", "That voice channel is full.");
  }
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
      // In a channel the clock is the room's, not mine.
      joinedAt: channel.activeSince ?? me.joinedAt,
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
  const moved = await env.DB.prepare("UPDATE voice_channels SET sfu = 1 WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM voice_members WHERE channel_id = ?1 AND relay = 0)").bind(channelId).run();
  return json(moved.meta.changes ? { sfu: true } : { sfu: false, outdated: true });
}

export async function token(env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await rateLimit(env, `lktoken:${user.id}`, 12, 60);
  const channel = await voiceFor(env, user.id, channelId);
  if (!channel || !(await inRoom(env, user.id, channelId))) throw notIn();
  if (!channel.sfu) throw new ApiError(409, "relay_not_needed", "This channel connects directly.");
  return json(await pass(env, voiceRoom(channelId, channel.epoch), user.username));
}

/**
 * Expelled or left the community. The statements go in the same batch that removes the membership: out of
 * its voice channels, and every relay room of the community gets a new name, so no pass already handed out
 * leads anywhere, whether or not they are listed as inside right now. `finish` then disconnects them.
 */
export async function expulsion(env: Env, communityId: number, userId: number) {
  const user = await env.DB.prepare("SELECT username FROM users WHERE id = ?").bind(userId).first<{ username: string }>();
  const { results } = await env.DB.prepare("SELECT id, epoch FROM voice_channels WHERE community_id = ?").bind(communityId).all<{ id: number; epoch: number }>();
  const inCommunity = "channel_id IN (SELECT id FROM voice_channels WHERE community_id = ?1)";
  return {
    statements: [
      env.DB.prepare(`DELETE FROM voice_signals WHERE ${inCommunity} AND (from_id = ?2 OR to_id = ?2)`).bind(communityId, userId),
      env.DB.prepare(`DELETE FROM voice_members WHERE ${inCommunity} AND user_id = ?2`).bind(communityId, userId),
      env.DB.prepare("UPDATE voice_channels SET epoch = epoch + 1 WHERE community_id = ?").bind(communityId),
    ],
    finish: async () => {
      if (user) await Promise.all(results.map((c) => evict(env, voiceRoom(c.id, c.epoch), user.username)));
    },
  };
}

/** Every few minutes: whoever stopped asking is put out, even if nobody else is asking. */
export async function sweep(env: Env): Promise<void> {
  await remove(env, "m.seen_at < ?", now() - STALE_SECONDS);
  // Correlated, so it costs one primary-key lookup per signal and reads no voice_members row when there are no signals.
  await env.DB.prepare("DELETE FROM voice_signals WHERE NOT EXISTS (SELECT 1 FROM voice_members m WHERE m.user_id = voice_signals.from_id)").run();
}
