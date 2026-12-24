/** Who may touch what. Every community route goes through one of these before reading or writing. */
import type { AuthUser } from "../auth";
import { ApiError, type Env } from "../util";

export const LIMITS = {
  /** Defaults; admins can change these two (see settings.ts). */
  owned: 5,
  joined: 20,
  members: 50,
  channels: 20,
  voiceChannels: 10,
  pendingInvites: 20,
  communityName: 32,
  channelName: 24,
} as const;

export interface Community {
  id: number;
  name: string;
  ownerId: number;
  muted: number;
}

export interface Channel extends Community {
  channelId: number;
  channelName: string;
}

/** A community you are not in answers exactly like one that does not exist. */
const gone = () => new ApiError(404, "not_found", "That community is not available.");
const channelGone = () => new ApiError(404, "channel_gone", "That channel is not available.");

export async function memberOf(env: Env, user: AuthUser, id: number): Promise<Community> {
  const row = await env.DB.prepare(
    `SELECT c.id AS id, c.name AS name, c.owner_id AS ownerId, m.muted AS muted
       FROM community_members m JOIN communities c ON c.id = m.community_id
      WHERE m.community_id = ? AND m.user_id = ? AND m.state = 'member'`,
  )
    .bind(id, user.id)
    .first<Community>();
  if (!row) throw gone();
  return row;
}

export async function ownerOf(env: Env, user: AuthUser, id: number): Promise<Community> {
  const community = await memberOf(env, user, id);
  if (community.ownerId !== user.id) throw new ApiError(403, "not_owner", "Only the owner can do that.");
  return community;
}

export async function channelFor(env: Env, user: AuthUser, channelId: number): Promise<Channel> {
  const row = await env.DB.prepare(
    `SELECT c.id AS id, c.name AS name, c.owner_id AS ownerId, m.muted AS muted, h.id AS channelId, h.name AS channelName
       FROM channels h
       JOIN communities c ON c.id = h.community_id
       JOIN community_members m ON m.community_id = c.id AND m.user_id = ? AND m.state = 'member'
      WHERE h.id = ?`,
  )
    .bind(user.id, channelId)
    .first<Channel>();
  if (!row) throw channelGone();
  return row;
}

export async function ownedChannel(env: Env, user: AuthUser, channelId: number): Promise<Channel> {
  const channel = await channelFor(env, user, channelId);
  if (channel.ownerId !== user.id) throw new ApiError(403, "not_owner", "Only the owner can do that.");
  return channel;
}
