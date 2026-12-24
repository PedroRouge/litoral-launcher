/** News: admins write them, everyone reads them on the launcher's home screen. Plain text, https links. */
import { audit } from "./audit";
import type { AuthUser } from "./auth";
import { stripControls } from "./chat/common";
import { save, settings } from "./settings";
import { ApiError, type Env, json, now, readJson } from "./util";

export const NEWS_MAX = 50;
const SHOWN = 20;
export const TITLE_MAX = 80;
export const BODY_MAX = 2000;

export interface NewsItem {
  id: number;
  title: string;
  body: string;
  link: string | null;
  createdAt: number;
  updatedAt: number;
}

function text(v: unknown, max: number, what: string): string {
  const t = typeof v === "string" ? stripControls(v.replace(/\r\n?/g, "\n")).replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "") : "";
  if (!t || t.length > max) throw new ApiError(400, "bad_news", `${what} must be 1-${max} characters.`);
  // Anything that looks like a tag is refused: no client ever has a reason to render it.
  if (/<[a-z!/?]/i.test(t)) throw new ApiError(400, "bad_news", `${what} is plain text: HTML is not allowed.`);
  return t;
}

export function httpsLink(v: unknown): string | null {
  if (v == null || v === "") return null;
  try {
    const u = new URL(String(v));
    if (u.protocol === "https:" && !u.username && !u.password && u.href.length <= 300) return u.href;
  } catch {
    /* fall through */
  }
  throw new ApiError(400, "bad_link", "Links must be https addresses of up to 300 characters.");
}

export async function list(env: Env): Promise<Response> {
  const { newsRev } = await settings(env);
  const { results } = await env.DB.prepare(`SELECT id, title, body, link, created_at AS createdAt, updated_at AS updatedAt FROM news ORDER BY id DESC LIMIT ${SHOWN}`).all<NewsItem>();
  return json({ rev: newsRev, news: results }, 200, { "cache-control": "public, max-age=60" });
}

const changed = (env: Env) => save(env, { newsRev: Date.now() });

export async function create(req: Request, env: Env, user: AuthUser): Promise<Response> {
  const b = await readJson(req, 12_000);
  const title = text(b.title, TITLE_MAX, "The title");
  const body = text(b.body, BODY_MAX, "The text");
  const link = httpsLink(b.link);
  const t = now();
  const made = await env.DB.prepare("INSERT INTO news (title, body, link, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").bind(title, body, link, t, t).run();
  const id = Number(made.meta.last_row_id);
  await env.DB.prepare(`DELETE FROM news WHERE id NOT IN (SELECT id FROM news ORDER BY id DESC LIMIT ${NEWS_MAX})`).run();
  await changed(env);
  await audit(env, user.id, "news.create", { type: "news", id });
  return json({ id }, 201);
}

const gone = () => new ApiError(404, "not_found", "That news item is gone.");

/** Only the fields sent change; `link: null` removes it. */
export async function update(req: Request, env: Env, user: AuthUser, id: number): Promise<Response> {
  const b = await readJson(req, 12_000);
  const title = b.title === undefined ? null : text(b.title, TITLE_MAX, "The title");
  const body = b.body === undefined ? null : text(b.body, BODY_MAX, "The text");
  const link = b.link === undefined ? undefined : httpsLink(b.link);
  const r = await env.DB.prepare("UPDATE news SET title = COALESCE(?, title), body = COALESCE(?, body), link = CASE WHEN ? THEN ? ELSE link END, updated_at = ? WHERE id = ?")
    .bind(title, body, link === undefined ? 0 : 1, link ?? null, now(), id)
    .run();
  if (!r.meta.changes) throw gone();
  await changed(env);
  await audit(env, user.id, "news.update", { type: "news", id });
  return json({ ok: true });
}

export async function remove(env: Env, user: AuthUser, id: number): Promise<Response> {
  const r = await env.DB.prepare("DELETE FROM news WHERE id = ?").bind(id).run();
  if (!r.meta.changes) throw gone();
  await changed(env);
  await audit(env, user.id, "news.delete", { type: "news", id });
  return json({ ok: true });
}
