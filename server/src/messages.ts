import type { AuthUser } from "./auth";
import { ApiError, type Env, json, now, parseUsername, rateLimit, readJson } from "./util";

const KEEP_SECONDS = 30 * 24 * 3600;
const TEXT_MAX = 500;
const LOADERS = ["vanilla", "fabric", "forge", "neoforge"];

const clean = (v: unknown, max: number, what: string): string => {
  if (typeof v !== "string") throw new ApiError(400, "bad_message", `${what} must be text.`);
  const t = v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
  if (!t || t.length > max) throw new ApiError(400, "bad_message", `${what} must be 1-${max} characters.`);
  return t;
};

/**
 * A shared instance is a recipe, not files: Minecraft version, loader and the exact CurseForge / Modrinth files.
 * The friend's launcher downloads everything from those sources, so the server stores a few KB, never a modpack.
 */
export function parseRecipe(v: unknown): string {
  if (!v || typeof v !== "object") throw new ApiError(400, "bad_instance", "Instance data is missing.");
  const r = v as Record<string, unknown>;
  const name = clean(r.name, 64, "Instance name");
  const mcVersion = clean(r.mcVersion, 24, "Minecraft version");
  if (!/^[0-9A-Za-z._-]+$/.test(mcVersion)) throw new ApiError(400, "bad_instance", "Bad Minecraft version.");
  const loader = typeof r.loader === "string" && LOADERS.includes(r.loader) ? r.loader : null;
  if (!loader) throw new ApiError(400, "bad_instance", "Bad loader.");
  const loaderVersion = r.loaderVersion == null || r.loaderVersion === "" ? null : clean(r.loaderVersion, 40, "Loader version");
  const modsIn = Array.isArray(r.mods) ? r.mods : [];
  if (modsIn.length > 300) throw new ApiError(400, "bad_instance", "Too many mods to share (limit 300).");
  const mods = modsIn.map((m) => {
    const o = (m ?? {}) as Record<string, unknown>;
    const source = o.source === "modrinth" ? "modrinth" : o.source === "curseforge" ? "curseforge" : null;
    const kind = o.kind === "resourcepacks" || o.kind === "shaders" ? o.kind : "mods";
    const id = typeof o.id === "number" ? String(o.id) : o.id;
    const file = typeof o.file === "number" ? String(o.file) : o.file;
    if (!source || typeof id !== "string" || typeof file !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(id) || !/^[A-Za-z0-9_-]{1,40}$/.test(file)) {
      throw new ApiError(400, "bad_instance", "A mod entry is not valid.");
    }
    return { source, kind, id, file, name: clean(o.name ?? "mod", 80, "Mod name") };
  });
  return JSON.stringify({ name, mcVersion, loader, loaderVersion, mods });
}

async function friendOf(env: Env, user: AuthUser, username: string): Promise<{ id: number; username: string }> {
  const other = await env.DB.prepare("SELECT id, username FROM users WHERE username_lower = ?").bind(username.toLowerCase()).first<{ id: number; username: string }>();
  if (!other) throw new ApiError(404, "user_not_found", "No user with that name.");
  const pair = `${Math.min(user.id, other.id)}:${Math.max(user.id, other.id)}`;
  const f = await env.DB.prepare("SELECT 1 AS ok FROM friendships WHERE pair_key = ? AND status = 'accepted'").bind(pair).first();
  if (!f) throw new ApiError(403, "not_friends", "You can only message your friends.");
  return other;
}

export async function send(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `msg:${user.id}`, 60, 60);
  const body = await readJson(req, 40_000);
  const other = await friendOf(env, user, parseUsername(body.username));
  const kind = body.instance !== undefined ? "instance" : "text";
  const text = kind === "instance" ? parseRecipe(body.instance) : clean(body.text, TEXT_MAX, "Message");
  const t = now();
  await env.DB.prepare("DELETE FROM messages WHERE created_at < ?").bind(t - KEEP_SECONDS).run();
  const r = await env.DB.prepare("INSERT INTO messages (from_id, to_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)").bind(user.id, other.id, kind, text, t).run();
  return json({ ok: true, id: r.meta.last_row_id }, 201);
}

/** The conversation with one friend after `after`, oldest first. Reading marks their messages as read. */
export async function conversation(env: Env, user: AuthUser, url: URL): Promise<Response> {
  const other = await friendOf(env, user, parseUsername(url.searchParams.get("with")));
  const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
  const { results } = await env.DB.prepare(
    `SELECT id, from_id AS fromId, kind, body, created_at AS createdAt FROM messages
      WHERE ((from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1)) AND id > ?3
      ORDER BY id ASC LIMIT 100`,
  )
    .bind(user.id, other.id, after)
    .all<{ id: number; fromId: number; kind: string; body: string; createdAt: number }>();
  await env.DB.prepare("UPDATE messages SET read_at = ? WHERE to_id = ? AND from_id = ? AND read_at IS NULL").bind(now(), user.id, other.id).run();
  return json({
    messages: results.map((m) => ({
      id: m.id,
      mine: m.fromId === user.id,
      kind: m.kind,
      createdAt: m.createdAt,
      ...(m.kind === "instance" ? { instance: JSON.parse(m.body) } : { text: m.body }),
    })),
  });
}

/** How many unread messages each friend has sent me. */
export async function unread(env: Env, user: AuthUser): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT u.username AS username, COUNT(*) AS count, MAX(m.id) AS lastId FROM messages m JOIN users u ON u.id = m.from_id
      WHERE m.to_id = ? AND m.read_at IS NULL GROUP BY m.from_id ORDER BY lastId DESC LIMIT 50`,
  )
    .bind(user.id)
    .all();
  return json({ unread: results });
}
