/** Creating and running communities: membership, invitations and channels. */
import type { AuthUser } from "../auth";
import { occupancy, occupancyStatements } from "../voice/channels";
import { emptyCommunity, expulsion, STALE_SECONDS } from "../voice/rooms";
import { friendOf } from "../chat/common";
import { ONLINE_WINDOW } from "../friends";
import { ApiError, type Env, json, now, parseUsername, rateLimit, readJson } from "../util";
import { LIMITS, memberOf, ownedChannel, ownerOf } from "./access";
import { type ChannelUnread, unreadStatement } from "./inbox";
import { purgeChannelFiles } from "./files";
import { settings } from "../settings";
import { channelName, communityName } from "./names";

const limit = (code: string, message: string) => new ApiError(409, code, message);
/** Changes to a community are rare: this only stops a script. */
const changing = (env: Env, user: AuthUser) => rateLimit(env, `community:${user.id}`, 60, 600);

const count = async (env: Env, sql: string, ...values: number[]) => (await env.DB.prepare(sql).bind(...values).first<{ n: number }>())?.n ?? 0;

// Every limit is a condition of the statement that writes: counting first and writing after would let
// parallel requests all see room. The counts afterwards only choose which error to report.
const JOINED = "(SELECT COUNT(*) FROM community_members WHERE user_id = ? AND state = 'member')";

export async function create(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await changing(env, user);
  const name = communityName((await readJson(req)).name);
  const { communitiesOwned: owned, communitiesJoined: joinedMax } = (await settings(env)).limits;
  const t = now();
  // One transaction; each insert only happens if the one before it did.
  const [made, , channel] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO communities (owner_id, name, created_at) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM communities WHERE owner_id = ?) < ? AND ${JOINED} < ?`).bind(user.id, name, t, user.id, owned, user.id, joinedMax),
    env.DB.prepare("INSERT INTO community_members (community_id, user_id, state, invited_by, created_at) SELECT last_insert_rowid(), ?, 'member', ?, ? WHERE changes() > 0").bind(user.id, user.id, t),
    env.DB.prepare("INSERT INTO channels (community_id, name, created_at) SELECT community_id, 'general', ? FROM community_members WHERE rowid = last_insert_rowid() AND changes() > 0").bind(t),
    env.DB.prepare("INSERT INTO voice_channels (community_id, name, created_at) SELECT community_id, 'general', ? FROM channels WHERE id = last_insert_rowid() AND changes() > 0").bind(t),
  ]);
  if (!made!.meta.changes) {
    if ((await count(env, "SELECT COUNT(*) AS n FROM communities WHERE owner_id = ?", user.id)) >= owned) throw limit("owned_limit", `You can own up to ${owned} communities.`);
    throw limit("joined_limit", `You can be in up to ${joinedMax} communities.`);
  }
  return json({ id: made!.meta.last_row_id, channelId: channel!.meta.last_row_id }, 201);
}

interface MemberRow {
  username: string;
  userId: number;
  state: "invited" | "member";
  lastSeen: number;
  status: string;
  skinHash: string | null;
}

/** One community with its channels (and what is unread in each) and its members. */
export async function detail(env: Env, user: AuthUser, id: number): Promise<Response> {
  const community = await memberOf(env, user, id);
  // Everything else in one round trip to the database.
  const [channelRows, memberRows, unreadRows, voiceRows, insideRows] = await env.DB.batch([
    env.DB.prepare("SELECT id, name FROM channels WHERE community_id = ? ORDER BY id").bind(id),
    env.DB.prepare(
      `SELECT u.username AS username, u.id AS userId, m.state AS state, u.last_seen AS lastSeen, u.status AS status, s.hash AS skinHash
         FROM community_members m JOIN users u ON u.id = m.user_id LEFT JOIN skins s ON s.user_id = u.id
        WHERE m.community_id = ? ORDER BY u.username_lower`,
    ).bind(id),
    unreadStatement(env, user.id, id),
    ...occupancyStatements(env, id, STALE_SECONDS),
  ]);
  const channels = channelRows!.results as unknown as { id: number; name: string }[];
  const members = memberRows!.results as unknown as MemberRow[];
  const unread = unreadRows!.results as unknown as ChannelUnread[];
  const t = now();
  return json({
    id,
    name: community.name,
    owner: community.ownerId === user.id,
    muted: !!community.muted,
    voice: occupancy(voiceRows, insideRows),
    channels: channels.map((c) => ({ id: c.id, name: c.name, unread: unread.find((u) => u.channelId === c.id)?.unread ?? 0 })),
    members: members.map((m) => ({
      username: m.username,
      owner: m.userId === community.ownerId,
      me: m.userId === user.id,
      invited: m.state === "invited",
      online: m.state === "member" && m.status !== "invisible" && t - m.lastSeen <= ONLINE_WINDOW,
      skinUrl: m.skinHash ? `/textures/${m.skinHash}` : null,
    })),
  });
}

export async function rename(req: Request, env: Env, user: AuthUser, id: number): Promise<Response> {
  await changing(env, user);
  await ownerOf(env, user, id);
  const name = communityName((await readJson(req)).name);
  await env.DB.prepare("UPDATE communities SET name = ? WHERE id = ?").bind(name, id).run();
  return json({ ok: true });
}

export async function remove(env: Env, user: AuthUser, id: number): Promise<Response> {
  await changing(env, user);
  await ownerOf(env, user, id);
  await removeCommunity(env, id);
  return json({ ok: true });
}

/** The caller has checked who is asking. */
export async function removeCommunity(env: Env, id: number): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id FROM channels WHERE community_id = ?").bind(id).all<{ id: number }>();
  await emptyCommunity(env, id);
  // Channels, members, messages and reactions go with it.
  await env.DB.prepare("DELETE FROM communities WHERE id = ?").bind(id).run();
  await purgeChannelFiles(env, results.map((c) => c.id));
}

export async function invite(req: Request, env: Env, user: AuthUser, id: number): Promise<Response> {
  await rateLimit(env, `cinvite:${user.id}`, 30, 3600);
  await memberOf(env, user, id);
  const friend = await friendOf(env, user, parseUsername((await readJson(req)).username));
  const added = await env.DB.prepare(
    `INSERT OR IGNORE INTO community_members (community_id, user_id, state, invited_by, created_at)
     SELECT ?, ?, 'invited', ?, ?
      WHERE (SELECT COUNT(*) FROM community_members WHERE community_id = ?) < ?
        AND (SELECT COUNT(*) FROM community_members WHERE user_id = ? AND state = 'invited') < ?`,
  )
    .bind(id, friend.id, user.id, now(), id, LIMITS.members, friend.id, LIMITS.pendingInvites)
    .run();
  if (!added.meta.changes) {
    const existing = await env.DB.prepare("SELECT state FROM community_members WHERE community_id = ? AND user_id = ?").bind(id, friend.id).first<{ state: string }>();
    if (existing) throw limit(existing.state === "member" ? "already_member" : "already_invited", "That player is already in or invited.");
    if ((await count(env, "SELECT COUNT(*) AS n FROM community_members WHERE community_id = ?", id)) >= LIMITS.members) throw limit("community_full", `A community holds up to ${LIMITS.members} players.`);
    throw limit("invite_limit", "That player has too many pending invitations.");
  }
  return json({ ok: true }, 201);
}

/** Answering an invitation. Only the invited player has one to answer. */
export async function respond(env: Env, user: AuthUser, id: number, accept: boolean): Promise<Response> {
  await changing(env, user);
  const row = await env.DB.prepare("SELECT 1 AS ok FROM community_members WHERE community_id = ? AND user_id = ? AND state = 'invited'").bind(id, user.id).first();
  if (!row) throw new ApiError(404, "not_found", "That invitation is gone.");
  if (!accept) {
    await env.DB.prepare("DELETE FROM community_members WHERE community_id = ? AND user_id = ? AND state = 'invited'").bind(id, user.id).run();
    return json({ ok: true });
  }
  const max = (await settings(env)).limits.communitiesJoined;
  const joined = await env.DB.prepare(
    `UPDATE community_members SET state = 'member', joined_after = COALESCE((SELECT MAX(id) FROM channel_messages), 0)
      WHERE community_id = ? AND user_id = ? AND state = 'invited' AND ${JOINED} < ?`,
  )
    .bind(id, user.id, user.id, max)
    .run();
  if (!joined.meta.changes) throw limit("joined_limit", `You can be in up to ${max} communities.`);
  return json({ ok: true });
}

/** Takes a person out, with the invitations they sent that nobody answered yet. */
export async function drop(env: Env, communityId: number, userId: number): Promise<void> {
  const voice = await expulsion(env, communityId, userId);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM community_members WHERE community_id = ? AND (user_id = ? OR (state = 'invited' AND invited_by = ?))").bind(communityId, userId, userId),
    env.DB.prepare("DELETE FROM channel_reads WHERE user_id = ? AND channel_id IN (SELECT id FROM channels WHERE community_id = ?)").bind(userId, communityId),
    env.DB.prepare("DELETE FROM channel_typing WHERE user_id = ? AND channel_id IN (SELECT id FROM channels WHERE community_id = ?)").bind(userId, communityId),
    // After the membership is gone, in the same transaction: joining again in between is not possible.
    ...voice.statements,
  ]);
  await voice.finish();
}

export async function leave(env: Env, user: AuthUser, id: number): Promise<Response> {
  await changing(env, user);
  const community = await memberOf(env, user, id);
  if (community.ownerId === user.id) throw limit("owner_cannot_leave", "The owner cannot leave. Delete the community instead.");
  await drop(env, id, user.id);
  return json({ ok: true });
}

/** The owner expels a member or withdraws an invitation. */
export async function kick(env: Env, user: AuthUser, id: number, username: string): Promise<Response> {
  await changing(env, user);
  await ownerOf(env, user, id);
  const other = await env.DB.prepare("SELECT u.id AS id FROM community_members m JOIN users u ON u.id = m.user_id WHERE m.community_id = ? AND u.username_lower = ?")
    .bind(id, username.toLowerCase())
    .first<{ id: number }>();
  if (!other) throw new ApiError(404, "not_member", "That player is not in the community.");
  if (other.id === user.id) throw new ApiError(400, "self", "You cannot expel yourself.");
  await drop(env, id, other.id);
  return json({ ok: true });
}

export async function mute(req: Request, env: Env, user: AuthUser, id: number): Promise<Response> {
  await changing(env, user);
  await memberOf(env, user, id);
  const on = (await readJson(req)).on === true;
  await env.DB.prepare("UPDATE community_members SET muted = ? WHERE community_id = ? AND user_id = ?").bind(on ? 1 : 0, id, user.id).run();
  return json({ ok: true });
}

const nameTaken = () => limit("name_taken", "There is already a channel with that name.");

export async function createChannel(req: Request, env: Env, user: AuthUser, id: number): Promise<Response> {
  await changing(env, user);
  await ownerOf(env, user, id);
  const name = channelName((await readJson(req)).name);
  const made = await env.DB.prepare("INSERT OR IGNORE INTO channels (community_id, name, created_at) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM channels WHERE community_id = ?) < ?")
    .bind(id, name, now(), id, LIMITS.channels)
    .run();
  if (!made.meta.changes) {
    if ((await count(env, "SELECT COUNT(*) AS n FROM channels WHERE community_id = ?", id)) >= LIMITS.channels) throw limit("channel_limit", `A community holds up to ${LIMITS.channels} channels.`);
    throw nameTaken();
  }
  return json({ id: made.meta.last_row_id }, 201);
}

export async function renameChannel(req: Request, env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await changing(env, user);
  await ownedChannel(env, user, channelId);
  const name = channelName((await readJson(req)).name);
  const done = await env.DB.prepare("UPDATE OR IGNORE channels SET name = ? WHERE id = ?").bind(name, channelId).run();
  if (!done.meta.changes) throw nameTaken();
  return json({ ok: true });
}

export async function removeChannel(env: Env, user: AuthUser, channelId: number): Promise<Response> {
  await changing(env, user);
  const channel = await ownedChannel(env, user, channelId);
  const gone = await env.DB.prepare("DELETE FROM channels WHERE id = ? AND (SELECT COUNT(*) FROM channels WHERE community_id = ?) > 1").bind(channelId, channel.id).run();
  if (!gone.meta.changes) throw limit("last_channel", "A community keeps at least one channel.");
  await purgeChannelFiles(env, [channelId]);
  return json({ ok: true });
}
