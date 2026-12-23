import type { AuthUser } from "./auth";
import { ApiError, type Env, json, now, parseUsername, rateLimit, readJson } from "./util";

/** An invite is only useful while the world is open, so it dies quickly. */
const INVITE_TTL = 15 * 60;
/** Host name (as playit gives it) with an optional port. Nothing else is ever shown to the friend or passed to the game. */
const ADDRESS_RE = /^[a-z0-9]([a-z0-9.-]{0,78}[a-z0-9])?(:\d{1,5})?$/;

const cleanText = (v: unknown, max: number): string | null => {
  if (v == null) return null;
  if (typeof v !== "string") throw new ApiError(400, "bad_text", "Expected text.");
  const t = v.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (t.length > max) throw new ApiError(400, "bad_text", `Text is limited to ${max} characters.`);
  return t || null;
};

export async function create(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `ginv:${user.id}`, 40, 3600);
  const body = await readJson(req);
  const target = parseUsername(body.username);
  const address = typeof body.address === "string" ? body.address.trim().toLowerCase() : "";
  if (!ADDRESS_RE.test(address)) throw new ApiError(400, "bad_address", "That is not a valid server address.");
  const port = address.split(":")[1];
  if (port && (Number(port) < 1 || Number(port) > 65535)) throw new ApiError(400, "bad_address", "That is not a valid server address.");
  const world = cleanText(body.world, 40);
  const version = cleanText(body.version, 16);

  const other = await env.DB.prepare("SELECT id, username FROM users WHERE username_lower = ?").bind(target.toLowerCase()).first<{ id: number; username: string }>();
  if (!other) throw new ApiError(404, "user_not_found", "No user with that name.");
  const pair = `${Math.min(user.id, other.id)}:${Math.max(user.id, other.id)}`;
  const friends = await env.DB.prepare("SELECT 1 AS ok FROM friendships WHERE pair_key = ? AND status = 'accepted'").bind(pair).first();
  // Only friends can invite each other, so strangers cannot push addresses into someone's game.
  if (!friends) throw new ApiError(403, "not_friends", "You can only invite your friends.");

  const t = now();
  await env.DB.prepare(
    `INSERT INTO game_invites (from_id, to_id, address, world, version, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (from_id, to_id) DO UPDATE SET address = excluded.address, world = excluded.world, version = excluded.version, created_at = excluded.created_at, expires_at = excluded.expires_at`,
  )
    .bind(user.id, other.id, address, world, version, t, t + INVITE_TTL)
    .run();
  return json({ ok: true, username: other.username }, 201);
}

/** Pending invites for me, newest first. Expired ones are swept on the way. */
export async function listMine(env: Env, user: AuthUser): Promise<Response> {
  const t = now();
  await env.DB.prepare("DELETE FROM game_invites WHERE expires_at <= ?").bind(t).run();
  const { results } = await env.DB.prepare(
    `SELECT g.id, u.username AS "from", g.address, g.world, g.version, g.created_at AS createdAt, g.expires_at AS expiresAt
       FROM game_invites g JOIN users u ON u.id = g.from_id
      WHERE g.to_id = ? ORDER BY g.created_at DESC LIMIT 20`,
  )
    .bind(user.id)
    .all();
  return json({ invites: results });
}

/** The invited friend dismisses or consumes it; the sender can also take it back. */
export async function remove(env: Env, user: AuthUser, id: number): Promise<Response> {
  const r = await env.DB.prepare("DELETE FROM game_invites WHERE id = ? AND (to_id = ?2 OR from_id = ?2)").bind(id, user.id).run();
  if (!r.meta.changes) throw new ApiError(404, "not_found", "No such invite.");
  return json({ ok: true });
}
