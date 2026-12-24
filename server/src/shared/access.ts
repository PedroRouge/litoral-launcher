import type { AuthUser } from "../auth";
import { areFriends } from "../chat/common";
import { ApiError, type Env } from "../util";

export interface Shared {
  id: string;
  ownerId: number;
  name: string;
  mcVersion: string;
  loader: string;
  loaderVersion: string | null;
  version: number;
  manifest: string | null;
  size: number;
  lockUser: number | null;
  lockToken: string | null;
  lockUntil: number;
  updatedBy: number | null;
  updatedAt: number;
}

export const COLUMNS = `s.id AS id, s.owner_id AS ownerId, s.name AS name, s.mc_version AS mcVersion, s.loader AS loader,
  s.loader_version AS loaderVersion, s.version AS version, s.size AS size, s.lock_user AS lockUser, s.lock_token AS lockToken,
  s.lock_until AS lockUntil, s.updated_by AS updatedBy, s.updated_at AS updatedAt`;

/** Someone without access gets the same answer as for a server that does not exist. */
export async function memberOf(env: Env, user: AuthUser, id: string): Promise<Shared> {
  const row = await env.DB.prepare(`SELECT ${COLUMNS}, s.manifest AS manifest FROM shared_servers s JOIN shared_members m ON m.shared_id = s.id AND m.user_id = ?2 WHERE s.id = ?1`)
    .bind(id, user.id)
    .first<Shared>();
  const gone = new ApiError(404, "shared_gone", "You no longer have access to that shared server.");
  if (!row) throw gone;
  // Ending a friendship ends the sharing too.
  if (row.ownerId !== user.id && !(await areFriends(env, row.ownerId, user.id))) throw gone;
  return row;
}

export async function ownerOf(env: Env, user: AuthUser, id: string): Promise<Shared> {
  const row = await memberOf(env, user, id);
  if (row.ownerId !== user.id) throw new ApiError(403, "not_owner", "Only the owner can do that.");
  return row;
}
