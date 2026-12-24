import type { AuthUser } from "./auth";
import { parseJoin } from "./join";
import { ApiError, type Env, json, now, parseUsername, rateLimit, readJson } from "./util";

/** A manifest lists every mod of a pack; this is room for a very large one. */
const PRESENCE_MAX_BYTES = 200_000;

/** Online = pinged presence in the last 200 s (a hidden window may ping late). Clients ping every 120 s (D1 free tier: ~100k writes/day). */
export const ONLINE_WINDOW = 200;
export const MAX_FRIENDS = 200;

interface Row {
  id: number;
  requester_id: number;
  addressee_id: number;
  status: "pending" | "accepted";
  created_at: number;
  username: string;
  last_seen: number;
  presence: string;
  activity: string | null;
  skin_hash: string | null;
  join_at: number | null;
}

export const pairKey = (a: number, b: number) => `${Math.min(a, b)}:${Math.max(a, b)}`;

/** Everything the client needs to render the friends panel in one round trip. */
export async function list(env: Env, user: AuthUser): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT f.id, f.requester_id, f.addressee_id, f.status, f.created_at,
            u.username, u.last_seen, u.status AS presence, u.activity, s.hash AS skin_hash, j.updated_at AS join_at
       FROM friendships f
       JOIN users u ON u.id = CASE WHEN f.requester_id = ?1 THEN f.addressee_id ELSE f.requester_id END
       LEFT JOIN skins s ON s.user_id = u.id
       LEFT JOIN presence_join j ON j.user_id = u.id
      WHERE f.requester_id = ?1 OR f.addressee_id = ?1
      ORDER BY u.username_lower`,
  )
    .bind(user.id)
    .all<Row>();
  const t = now();
  const friends: unknown[] = [];
  const incoming: unknown[] = [];
  const outgoing: unknown[] = [];
  for (const r of results) {
    const skinUrl = r.skin_hash ? `/textures/${r.skin_hash}` : null;
    if (r.status === "accepted") {
      // "invisible" friends look offline; their activity is never shown.
      const online = t - r.last_seen <= ONLINE_WINDOW && r.presence !== "invisible";
      friends.push({ username: r.username, online, status: online ? r.presence : "offline", activity: online ? r.activity : null, joinable: online && r.join_at !== null && t - r.join_at <= ONLINE_WINDOW, lastSeen: online ? null : r.last_seen || null, skinUrl });
    } else if (r.addressee_id === user.id) {
      incoming.push({ id: r.id, username: r.username, createdAt: r.created_at, skinUrl });
    } else {
      outgoing.push({ id: r.id, username: r.username, createdAt: r.created_at, skinUrl });
    }
  }
  return json({ friends, incoming, outgoing });
}

export async function request(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `freq:${user.id}`, 20, 3600);
  const target = parseUsername((await readJson(req)).username);
  const other = await env.DB.prepare("SELECT id, username FROM users WHERE username_lower = ?").bind(target.toLowerCase()).first<{ id: number; username: string }>();
  // Same answer as for a real user who ignores you would leak nothing extra, but a missing user is a plain 404.
  if (!other) throw new ApiError(404, "user_not_found", "No user with that name.");
  if (other.id === user.id) throw new ApiError(400, "self", "You cannot add yourself.");

  const existing = await env.DB.prepare("SELECT id, requester_id, status FROM friendships WHERE pair_key = ?").bind(pairKey(user.id, other.id)).first<{ id: number; requester_id: number; status: string }>();
  if (existing) {
    if (existing.status === "accepted") throw new ApiError(409, "already_friends", "You are already friends.");
    if (existing.requester_id === user.id) throw new ApiError(409, "already_requested", "Request already sent.");
    // They asked you first: asking back means yes.
    await env.DB.prepare("UPDATE friendships SET status = 'accepted' WHERE id = ?").bind(existing.id).run();
    return json({ status: "accepted", username: other.username });
  }
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM friendships WHERE requester_id = ?1 OR addressee_id = ?1").bind(user.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_FRIENDS) throw new ApiError(409, "friend_limit", `Friend list is full (${MAX_FRIENDS}).`);
  try {
    await env.DB.prepare("INSERT INTO friendships (requester_id, addressee_id, pair_key, status, created_at) VALUES (?, ?, ?, 'pending', ?)")
      .bind(user.id, other.id, pairKey(user.id, other.id), now())
      .run();
  } catch {
    throw new ApiError(409, "already_requested", "Request already sent.");
  }
  return json({ status: "pending", username: other.username }, 201);
}

export async function respond(env: Env, user: AuthUser, id: number, accept: boolean): Promise<Response> {
  const row = await env.DB.prepare("SELECT id, addressee_id, status FROM friendships WHERE id = ?").bind(id).first<{ id: number; addressee_id: number; status: string }>();
  // Only the person who was asked can answer, and only while it is pending.
  if (!row || row.addressee_id !== user.id || row.status !== "pending") throw new ApiError(404, "not_found", "No such pending request.");
  if (accept) await env.DB.prepare("UPDATE friendships SET status = 'accepted' WHERE id = ?").bind(id).run();
  else await env.DB.prepare("DELETE FROM friendships WHERE id = ?").bind(id).run();
  return json({ ok: true });
}

/** Removes a friend, or cancels a request you sent. */
export async function remove(env: Env, user: AuthUser, username: string): Promise<Response> {
  const other = await env.DB.prepare("SELECT id FROM users WHERE username_lower = ?").bind(username.toLowerCase()).first<{ id: number }>();
  if (!other) throw new ApiError(404, "user_not_found", "No user with that name.");
  const r = await env.DB.prepare("DELETE FROM friendships WHERE pair_key = ?").bind(pairKey(user.id, other.id)).run();
  if (!r.meta.changes) throw new ApiError(404, "not_found", "You are not friends with that user.");
  // Someone who is no longer a friend does not stay in a call with you.
  await env.DB.prepare("DELETE FROM call_members WHERE user_id = ?1 AND call_id = (SELECT call_id FROM call_members WHERE user_id = ?2)").bind(other.id, user.id).run();
  return json({ ok: true });
}

export async function setPresence(req: Request, env: Env, user: AuthUser, server: object): Promise<Response> {
  const body = await readJson(req, PRESENCE_MAX_BYTES);
  const status = body.status ?? "online";
  if (status !== "online" && status !== "away" && status !== "invisible") throw new ApiError(400, "bad_status", "status must be online, away or invisible.");
  let activity: string | null = null;
  if (body.activity != null) {
    if (typeof body.activity !== "string" || body.activity.length > 40) throw new ApiError(400, "bad_activity", "activity must be text up to 40 characters.");
    activity = body.activity.replace(/[\u0000-\u001f\u007f]/g, "").trim() || null;
  }
  // Checked before anything is written. Leaving it out (older launchers always do) withdraws the offer.
  const join = body.join == null ? null : parseJoin(body.join);
  const t = now();
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET last_seen = ?, status = ?, activity = ? WHERE id = ?").bind(t, status, activity, user.id),
    join
      ? env.DB.prepare(
          "INSERT INTO presence_join (user_id, address, manifest, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET address = excluded.address, manifest = excluded.manifest, updated_at = excluded.updated_at",
        ).bind(user.id, join.address, join.manifest, t)
      : env.DB.prepare("DELETE FROM presence_join WHERE user_id = ?").bind(user.id),
  ]);
  return json({ ok: true, server });
}

/** How to join a friend who is hosting. Only accepted friends ever see the address or the mod list. */
export async function join(env: Env, user: AuthUser, username: string): Promise<Response> {
  const other = await env.DB.prepare("SELECT id, last_seen, status FROM users WHERE username_lower = ?").bind(username.toLowerCase()).first<{ id: number; last_seen: number; status: string }>();
  if (!other) throw new ApiError(404, "user_not_found", "No user with that name.");
  const friends = await env.DB.prepare("SELECT 1 AS ok FROM friendships WHERE pair_key = ? AND status = 'accepted'").bind(pairKey(user.id, other.id)).first();
  if (!friends) throw new ApiError(403, "not_friends", "You can only join your friends.");
  const t = now();
  const row = await env.DB.prepare("SELECT address, manifest, updated_at AS updatedAt FROM presence_join WHERE user_id = ?").bind(other.id).first<{ address: string; manifest: string; updatedAt: number }>();
  if (!row || other.status === "invisible" || t - other.last_seen > ONLINE_WINDOW || t - row.updatedAt > ONLINE_WINDOW) {
    throw new ApiError(404, "not_hosting", "That friend is not hosting anything right now.");
  }
  return json({ address: row.address, manifest: JSON.parse(row.manifest), updatedAt: row.updatedAt });
}
