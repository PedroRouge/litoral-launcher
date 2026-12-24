/** What the launcher asks about communities together with its unread messages: one request for both. */
import type { AuthUser } from "../auth";
import type { Env } from "../util";

/** Unread counting stops here, so a busy channel never costs more than this many rows. */
const UNREAD_CAP = 100;

export interface CommunitySummary {
  id: number;
  name: string;
  owner: boolean;
  muted: boolean;
  unread: number;
  lastId: number;
}

export interface CommunityInvite {
  id: number;
  name: string;
  from: string;
}

interface Row {
  id: number;
  name: string;
  ownerId: number;
  state: "invited" | "member";
  muted: number;
  inviter: string | null;
}

export interface ChannelUnread {
  communityId: number;
  channelId: number;
  unread: number;
  lastId: number;
}

/** Unread messages per channel for one person, optionally in a single community. A statement, so it can go in a batch. */
export function unreadStatement(env: Env, userId: number, communityId: number | null = null) {
  return env.DB.prepare(
    `SELECT m.community_id AS communityId, h.id AS channelId,
            (SELECT COUNT(*) FROM (
               SELECT 1 FROM channel_messages x
                WHERE x.channel_id = h.id AND x.id > MAX(COALESCE(r.last_id, 0), m.joined_after) AND x.from_id != ?1
                LIMIT ${UNREAD_CAP})) AS unread,
            COALESCE((SELECT MAX(x.id) FROM channel_messages x WHERE x.channel_id = h.id AND x.from_id != ?1), 0) AS lastId
       FROM community_members m
       JOIN channels h ON h.community_id = m.community_id
       LEFT JOIN channel_reads r ON r.user_id = m.user_id AND r.channel_id = h.id
      WHERE m.user_id = ?1 AND m.state = 'member' AND (?2 IS NULL OR m.community_id = ?2)`,
  ).bind(userId, communityId);
}

export async function communityInbox(env: Env, user: AuthUser): Promise<{ communities: CommunitySummary[]; invites: CommunityInvite[] }> {
  const { results } = await env.DB.prepare(
    `SELECT c.id AS id, c.name AS name, c.owner_id AS ownerId, m.state AS state, m.muted AS muted, u.username AS inviter
       FROM community_members m JOIN communities c ON c.id = m.community_id LEFT JOIN users u ON u.id = m.invited_by
      WHERE m.user_id = ? ORDER BY c.id`,
  )
    .bind(user.id)
    .all<Row>();
  if (!results.length) return { communities: [], invites: [] };
  const channels = (await unreadStatement(env, user.id).all<ChannelUnread>()).results;
  return {
    communities: results
      .filter((r) => r.state === "member")
      .map((r) => {
        const own = channels.filter((c) => c.communityId === r.id);
        return {
          id: r.id,
          name: r.name,
          owner: r.ownerId === user.id,
          muted: !!r.muted,
          unread: Math.min(UNREAD_CAP, own.reduce((n, c) => n + c.unread, 0)),
          lastId: Math.max(0, ...own.map((c) => c.lastId)),
        };
      }),
    invites: results.filter((r) => r.state === "invited").map((r) => ({ id: r.id, name: r.name, from: r.inviter ?? "" })),
  };
}
