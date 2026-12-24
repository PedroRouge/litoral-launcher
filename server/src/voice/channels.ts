/** Who may run the voice channels of a community: the owner, like text channels. */
import type { AuthUser } from "../auth";
import { LIMITS, memberOf, ownerOf } from "../communities/access";
import { channelName } from "../communities/names";
import { ApiError, type Env, json, now, rateLimit, readJson } from "../util";
import { emptyChannel } from "./rooms";

const changing = (env: Env, user: AuthUser) => rateLimit(env, `community:${user.id}`, 60, 600);
const nameTaken = () => new ApiError(409, "name_taken", "There is already a channel with that name.");
const gone = () => new ApiError(404, "channel_gone", "That channel is not available.");

export interface VoiceChannel {
  id: number;
  communityId: number;
  sfu: number;
  epoch: number;
  /** When the room stopped being empty; only meaningful while someone is inside. */
  activeSince: number | null;
}

/** A voice channel of a community this person is in; anything else looks like it does not exist. */
export async function voiceFor(env: Env, userId: number, channelId: number): Promise<VoiceChannel | null> {
  return env.DB.prepare(
    `SELECT v.id AS id, v.community_id AS communityId, v.sfu AS sfu, v.epoch AS epoch, v.active_since AS activeSince FROM voice_channels v
       JOIN community_members m ON m.community_id = v.community_id AND m.user_id = ? AND m.state = 'member'
      WHERE v.id = ?`,
  )
    .bind(userId, channelId)
    .first<VoiceChannel>();
}

async function owned(env: Env, user: AuthUser, channelId: number): Promise<VoiceChannel> {
  const channel = await voiceFor(env, user.id, channelId);
  if (!channel) throw gone();
  await ownerOf(env, user, channel.communityId);
  return channel;
}

export async function create(req: Request, env: Env, user: AuthUser, communityId: number): Promise<Response> {
  await changing(env, user);
  await ownerOf(env, user, communityId);
  const name = channelName((await readJson(req)).name);
  const made = await env.DB.prepare("INSERT OR IGNORE INTO voice_channels (community_id, name, created_at) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM voice_channels WHERE community_id = ?) < ?")
    .bind(communityId, name, now(), communityId, LIMITS.voiceChannels)
    .run();
  if (!made.meta.changes) {
    const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM voice_channels WHERE community_id = ?").bind(communityId).first<{ n: number }>())?.n ?? 0;
    if (n >= LIMITS.voiceChannels) throw new ApiError(409, "voice_limit", `A community holds up to ${LIMITS.voiceChannels} voice channels.`);
    throw nameTaken();
  }
  return json({ id: made.meta.last_row_id }, 201);
}

export async function rename(req: Request, env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await changing(env, user);
  await owned(env, user, channelId);
  const name = channelName((await readJson(req)).name);
  const done = await env.DB.prepare("UPDATE OR IGNORE voice_channels SET name = ? WHERE id = ?").bind(name, channelId).run();
  if (!done.meta.changes) throw nameTaken();
  return json({ ok: true });
}

/** Whoever is inside finds out on their next poll. */
export async function remove(env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await changing(env, user);
  await owned(env, user, channelId);
  await emptyChannel(env, channelId);
  await env.DB.prepare("DELETE FROM voice_channels WHERE id = ?").bind(channelId).run();
  return json({ ok: true });
}

interface Inside {
  channelId: number;
  username: string;
  joinedAt: number;
}

/**
 * The two reads behind the voice channel list, for a batch. The caller has already checked membership.
 * `occupancy` turns their rows into the channels with who is in each right now.
 */
export function occupancyStatements(env: Env, communityId: number, staleSeconds: number) {
  return [
    env.DB.prepare("SELECT id, name, active_since AS activeSince FROM voice_channels WHERE community_id = ? ORDER BY id").bind(communityId),
    env.DB.prepare(
      `SELECT m.channel_id AS channelId, u.username AS username, m.joined_at AS joinedAt
         FROM voice_members m JOIN voice_channels v ON v.id = m.channel_id JOIN users u ON u.id = m.user_id
        WHERE v.community_id = ? AND m.seen_at >= ? ORDER BY m.joined_at, u.username_lower`,
    ).bind(communityId, now() - staleSeconds),
  ] as const;
}

export function occupancy(channels: D1Result | undefined, inside: D1Result | undefined) {
  const t = now();
  const members = (inside?.results ?? []) as unknown as Inside[];
  return ((channels?.results ?? []) as unknown as { id: number; name: string; activeSince: number | null }[]).map(({ activeSince, ...c }) => {
    const here = members.filter((m) => m.channelId === c.id);
    return {
      ...c,
      // How long the channel has been in use; an empty one (hung presence does not count) has no clock.
      seconds: here.length ? Math.max(0, t - (activeSince ?? Math.min(...here.map((m) => m.joinedAt)))) : null,
      // `seconds` per person is what launchers up to 0.1.34 require.
      members: here.map((m) => ({ username: m.username, seconds: Math.max(0, t - m.joinedAt) })),
    };
  });
}
