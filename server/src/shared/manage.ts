/** Creating, listing, inviting and removing people. */
import type { AuthUser } from "../auth";
import { clean, friendOf } from "../chat/common";
import { ApiError, type Env, json, now, parseUsername, rateLimit, readJson, USERNAME_RE } from "../util";
import { COLUMNS, memberOf, ownerOf, type Shared } from "./access";
import { collectDelivered, drop, stored } from "./mailbox";
import { current, EGRESS_MONTH_BYTES, month } from "./sync";
import { settings } from "../settings";

const MAX_OWNED = 2;
const MAX_MEMBERS = 5;
const LOADERS = ["vanilla", "fabric", "forge", "neoforge", "quilt"];
const TOKEN = /^[0-9A-Za-z._+-]{1,40}$/;

export async function create(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `shnew:${user.id}`, 10, 3600);
  const b = await readJson(req);
  const name = clean(b.name, 40, "Server name");
  const mc = typeof b.mcVersion === "string" && TOKEN.test(b.mcVersion) ? b.mcVersion : null;
  const loader = typeof b.loader === "string" && LOADERS.includes(b.loader) ? b.loader : null;
  const lv = typeof b.loaderVersion === "string" && TOKEN.test(b.loaderVersion) ? b.loaderVersion : null;
  if (!mc || !loader || (loader !== "vanilla" && !lv)) throw new ApiError(400, "bad_server", "Server data is not valid.");
  const owned = await env.DB.prepare("SELECT COUNT(*) AS n FROM shared_servers WHERE owner_id = ?").bind(user.id).first<{ n: number }>();
  if ((owned?.n ?? 0) >= MAX_OWNED) throw new ApiError(409, "too_many", `You can share up to ${MAX_OWNED} servers.`);
  const id = crypto.randomUUID();
  const t = now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO shared_servers (id, owner_id, name, mc_version, loader, loader_version, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(id, user.id, name, mc, loader, lv, t, t),
    env.DB.prepare("INSERT INTO shared_members (shared_id, user_id, created_at) VALUES (?, ?, ?)").bind(id, user.id, t),
  ]);
  return json({ id }, 201);
}

export async function list(env: Env, user: AuthUser): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT ${COLUMNS}, u.username AS owner FROM shared_servers s JOIN shared_members m ON m.shared_id = s.id AND m.user_id = ?1 JOIN users u ON u.id = s.owner_id
      WHERE s.owner_id = ?1 OR EXISTS (SELECT 1 FROM friendships f WHERE f.status = 'accepted' AND f.pair_key = min(s.owner_id, ?1) || ':' || max(s.owner_id, ?1))
      ORDER BY s.created_at`,
  )
    .bind(user.id)
    .all<Shared & { owner: string }>();
  const t = now();
  const items = [];
  for (const s of results) {
    const members = await env.DB.prepare("SELECT u.username AS username, m.user_id AS userId, m.have_version AS haveVersion, m.have AS have FROM shared_members m JOIN users u ON u.id = m.user_id WHERE m.shared_id = ? ORDER BY m.created_at")
      .bind(s.id)
      .all<{ username: string; userId: number; haveVersion: number; have: string }>();
    const full = await env.DB.prepare("SELECT manifest FROM shared_servers WHERE id = ?").bind(s.id).first<{ manifest: string | null }>();
    const chunks = current({ ...s, manifest: full?.manifest ?? null });
    const inStorage = await stored(env, s.id);
    const running = s.lockUser !== null && s.lockUntil >= t ? members.results.find((m) => m.userId === s.lockUser)?.username ?? null : null;
    items.push({
      id: s.id,
      name: s.name,
      owner: s.owner,
      mine: s.ownerId === user.id,
      mcVersion: s.mcVersion,
      loader: s.loader,
      loaderVersion: s.loaderVersion,
      version: s.version,
      size: s.size,
      runningBy: running,
      members: members.results.map((m) => {
        const have = new Set(JSON.parse(m.have) as string[]);
        const lacks = [...chunks.keys()].filter((h) => !have.has(h));
        return {
          username: m.username,
          me: m.userId === user.id,
          // `current` has this version; `waiting` can download it; `expired` needs it sent again.
          state: s.version > 0 && m.haveVersion === s.version ? "current" : lacks.every((h) => inStorage.has(h)) && s.version > 0 ? "waiting" : "expired",
        };
      }),
    });
  }
  const used = await env.DB.prepare("SELECT (SELECT COALESCE(SUM(size), 0) FROM shared_chunks) AS stored, (SELECT COALESCE(SUM(bytes), 0) FROM shared_egress WHERE month = ?) AS downloaded").bind(month()).first<{ stored: number; downloaded: number }>();
  return json({ items, usage: { stored: used?.stored ?? 0, downloaded: used?.downloaded ?? 0, downloadLimit: EGRESS_MONTH_BYTES, worldLimit: (await settings(env)).limits.maxWorldBytes } });
}

/** Adds a friend. `card: true` also posts the invitation in the chat (done once the files are up). */
export async function addMember(req: Request, env: Env, user: AuthUser, id: string): Promise<Response> {
  await rateLimit(env, `shinv:${user.id}`, 30, 3600);
  const s = await ownerOf(env, user, id);
  const b = await readJson(req);
  const other = await friendOf(env, user, parseUsername(b.username));
  const t = now();
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM shared_members WHERE shared_id = ?").bind(id).first<{ n: number }>();
  const already = await env.DB.prepare("SELECT 1 AS ok FROM shared_members WHERE shared_id = ? AND user_id = ?").bind(id, other.id).first();
  if (!already && (count?.n ?? 0) >= MAX_MEMBERS) throw new ApiError(409, "too_many", `Up to ${MAX_MEMBERS} people can share a server.`);
  await env.DB.prepare("INSERT OR IGNORE INTO shared_members (shared_id, user_id, created_at) VALUES (?, ?, ?)").bind(id, other.id, t).run();
  if (b.card === true) {
    // Launchers that predate shared servers only show this text.
    const text = `Te compartí el servidor "${s.name}". Actualizá Litoral Launcher para agregarlo.`;
    await env.DB.prepare("INSERT INTO messages (from_id, to_id, kind, body, created_at, shared_id) VALUES (?, ?, 'text', ?, ?, ?)").bind(user.id, other.id, text, t, id).run();
  }
  return json({ ok: true }, 201);
}

/** The owner takes access away; a member may also leave. */
export async function removeMember(env: Env, user: AuthUser, id: string, username: string): Promise<Response> {
  const s = await memberOf(env, user, id);
  if (!USERNAME_RE.test(username)) throw new ApiError(404, "not_found", "Not found.");
  const other = await env.DB.prepare("SELECT id FROM users WHERE username_lower = ?").bind(username.toLowerCase()).first<{ id: number }>();
  if (!other || other.id === s.ownerId) throw new ApiError(404, "not_found", "Not found.");
  if (user.id !== s.ownerId && user.id !== other.id) throw new ApiError(403, "not_owner", "Only the owner can do that.");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM shared_members WHERE shared_id = ? AND user_id = ?").bind(id, other.id),
    env.DB.prepare("UPDATE shared_servers SET lock_user = NULL, lock_token = NULL, lock_until = 0 WHERE id = ? AND lock_user = ?").bind(id, other.id),
  ]);
  await collectDelivered(env, id, current(s));
  return json({ ok: true });
}

/** Owner only: ends the sharing. Everyone keeps the copy on their own PC. */
export async function destroy(env: Env, user: AuthUser, id: string): Promise<Response> {
  await ownerOf(env, user, id);
  const all = [...(await stored(env, id))];
  await env.DB.batch([
    env.DB.prepare("DELETE FROM shared_members WHERE shared_id = ?").bind(id),
    env.DB.prepare("DELETE FROM shared_servers WHERE id = ?").bind(id),
  ]);
  // A failure here is picked up by the daily cleanup.
  await drop(env, id, all).catch((e) => console.error("shared purge failed", e));
  return json({ ok: true });
}
