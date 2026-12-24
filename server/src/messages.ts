import type { AuthUser } from "./auth";
import { clean, friendOf, hiddenUpTo, KEEP_SECONDS, pairKey, parseClientId, parseReplyTo, TEXT_MAX } from "./chat/common";
import { filesEnabled } from "./chat/storage";
import { settings } from "./settings";
import { ApiError, type Env, json, now, parseUsername, rateLimit, readJson } from "./util";

const LOADERS = ["vanilla", "fabric", "forge", "neoforge", "quilt"];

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

export async function send(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `msg:${user.id}`, 60, 60);
  const body = await readJson(req, 40_000);
  const other = await friendOf(env, user, parseUsername(body.username));
  const kind = body.instance !== undefined ? "instance" : "text";
  const text = kind === "instance" ? parseRecipe(body.instance) : clean(body.text, TEXT_MAX, "Message");
  const replyTo = await parseReplyTo(env, user, other.id, body.replyTo);
  const clientId = parseClientId(body.clientId);
  // Only a retry pays for the lookup: the first attempt may have been saved before the answer got lost.
  if (clientId && body.retry === true) {
    const saved = await env.DB.prepare("SELECT id FROM messages WHERE from_id = ? AND to_id = ? AND client_id = ?").bind(user.id, other.id, clientId).first<{ id: number }>();
    if (saved) return json({ ok: true, id: saved.id }, 201);
  }
  // One round trip. Old messages are left to the daily cleanup, so sending never scans the table.
  const [r] = await env.DB.batch([
    env.DB.prepare("INSERT INTO messages (from_id, to_id, kind, body, created_at, reply_to, client_id) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(user.id, other.id, kind, text, now(), replyTo, clientId),
    env.DB.prepare("DELETE FROM chat_typing WHERE from_id = ? AND to_id = ?").bind(user.id, other.id),
  ]);
  return json({ ok: true, id: r!.meta.last_row_id }, 201);
}

export interface MessageRow {
  id: number;
  fromId: number;
  kind: string;
  body: string;
  createdAt: number;
  replyTo: number | null;
  fileId: number | null;
  name: string | null;
  mime: string | null;
  size: number | null;
  durationMs: number | null;
  clientId: string | null;
  /** Set on the invitation to a shared server. */
  sharedId?: string | null;
  sharedName?: string | null;
  sharedMc?: string | null;
  sharedLoader?: string | null;
  sharedSize?: number | null;
}

export function toMessage(m: MessageRow, me: number) {
  const mine = m.fromId === me;
  // Only the sender has a use for its own id.
  const base = { id: m.id, mine, kind: m.kind, createdAt: m.createdAt, replyTo: m.replyTo, ...(mine && m.clientId ? { clientId: m.clientId } : {}) };
  // Kept as `text` so launchers that predate shared servers still show a sentence.
  if (m.sharedId) return { ...base, text: m.body, server: { id: m.sharedId, name: m.sharedName ?? null, mcVersion: m.sharedMc ?? null, loader: m.sharedLoader ?? null, size: m.sharedSize ?? 0 } };
  if (m.kind === "instance") return { ...base, instance: JSON.parse(m.body) };
  if (m.kind !== "file" || m.fileId === null) return { ...base, text: m.body };
  return {
    ...base,
    // Launchers that predate files only show `text`.
    text: m.body || `[Archivo: ${m.name}]`,
    caption: m.body || null,
    attachment: { id: m.fileId, name: m.name, mime: m.mime, size: m.size, durationMs: m.durationMs },
  };
}

/**
 * The conversation with one friend after `after`, oldest first. Reading marks their messages as read.
 * `v=2` adds what can change on old messages or has no message at all: reactions, typing and whether files work.
 */
export async function conversation(env: Env, user: AuthUser, url: URL): Promise<Response> {
  const other = await friendOf(env, user, parseUsername(url.searchParams.get("with")));
  const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
  const { results } = await env.DB.prepare(
    `SELECT m.id AS id, m.from_id AS fromId, m.kind AS kind, m.body AS body, m.created_at AS createdAt, m.reply_to AS replyTo, m.client_id AS clientId,
            m.shared_id AS sharedId, sh.name AS sharedName, sh.mc_version AS sharedMc, sh.loader AS sharedLoader, sh.size AS sharedSize,
            a.id AS fileId, a.name AS name, a.mime AS mime, a.size AS size, a.duration_ms AS durationMs
       FROM messages m LEFT JOIN attachments a ON a.id = m.file_id LEFT JOIN shared_servers sh ON sh.id = m.shared_id
      WHERE ((m.from_id = ?1 AND m.to_id = ?2) OR (m.from_id = ?2 AND m.to_id = ?1)) AND m.id > ?3 AND m.created_at > ?4
      ORDER BY m.id ASC LIMIT 100`,
  )
    .bind(user.id, other.id, after, hiddenUpTo(user))
    .all<MessageRow>();
  await env.DB.prepare("UPDATE messages SET read_at = ? WHERE to_id = ? AND from_id = ? AND read_at IS NULL").bind(now(), user.id, other.id).run();
  const messages = results.map((m) => toMessage(m, user.id));
  if (url.searchParams.get("v") !== "2") return json({ messages });

  const reactions = await env.DB.prepare("SELECT r.message_id AS messageId, r.emoji AS emoji, r.user_id AS userId FROM reactions r JOIN messages m ON m.id = r.message_id WHERE r.pair_key = ? AND m.created_at > ? ORDER BY r.created_at LIMIT 500")
    .bind(pairKey(user.id, other.id), hiddenUpTo(user))
    .all<{ messageId: number; emoji: string; userId: number }>();
  const typing = await env.DB.prepare("SELECT 1 AS ok FROM chat_typing WHERE from_id = ? AND to_id = ? AND until > ?").bind(other.id, user.id, now()).first();
  return json({
    messages,
    reactions: reactions.results.map((r) => ({ messageId: r.messageId, emoji: r.emoji, mine: r.userId === user.id })),
    typing: !!typing,
    files: filesEnabled(env) && (await settings(env)).features.uploads,
  });
}

/** How many unread messages each friend has sent me, plus whatever else the launcher shows as news. */
export async function unread(env: Env, user: AuthUser, extra: object = {}): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT u.username AS username, COUNT(*) AS count, MAX(m.id) AS lastId FROM messages m JOIN users u ON u.id = m.from_id
      WHERE m.to_id = ? AND m.read_at IS NULL AND m.created_at > ? GROUP BY m.from_id ORDER BY lastId DESC LIMIT 50`,
  )
    .bind(user.id, hiddenUpTo(user))
    .all();
  return json({ unread: results, ...extra });
}
