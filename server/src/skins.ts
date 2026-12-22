import type { AuthUser } from "./auth";
import { ApiError, type Env, json, now, rateLimit, sha256Hex } from "./util";

import { sanitizeSkinPng } from "./png";

const MAX_BYTES = 16 * 1024;

export async function upload(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `skin:${user.id}`, 20, 3600);
  const model = new URL(req.url).searchParams.get("model") ?? "classic";
  if (model !== "classic" && model !== "slim") throw new ApiError(400, "bad_model", "model must be classic or slim.");
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BYTES) throw new ApiError(413, "skin_too_large", "Skin file is too large (16 KB max).");
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw new ApiError(413, "skin_too_large", "Skin file is too large (16 KB max).");
  // Store a re-encoded copy: nothing the uploader hid in the file ever reaches another player.
  const clean = (await sanitizeSkinPng(bytes)).png;
  const hash = await sha256Hex(clean);
  await env.DB.prepare(
    "INSERT INTO skins (user_id, model, hash, png, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET model = excluded.model, hash = excluded.hash, png = excluded.png, updated_at = excluded.updated_at",
  )
    .bind(user.id, model, hash, clean, now())
    .run();
  return json({ hash, model, url: `/textures/${hash}` });
}

export async function mine(env: Env, user: AuthUser): Promise<Response> {
  const row = await env.DB.prepare("SELECT hash, model, updated_at AS updatedAt FROM skins WHERE user_id = ?").bind(user.id).first<{ hash: string; model: string; updatedAt: number }>();
  return json({ skin: row ? { ...row, url: `/textures/${row.hash}` } : null });
}

export async function remove(env: Env, user: AuthUser): Promise<Response> {
  await env.DB.prepare("DELETE FROM skins WHERE user_id = ?").bind(user.id).run();
  return json({ ok: true });
}

/** Public and immutable: the URL is the hash of the content, so it can be cached forever. */
export async function serve(env: Env, hash: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT png FROM skins WHERE hash = ? LIMIT 1").bind(hash).first<{ png: ArrayBuffer | number[] }>();
  if (!row) return json({ error: { code: "not_found", message: "No such skin." } }, 404);
  // D1 hands BLOBs back as an array of numbers, not as bytes.
  const bytes = row.png instanceof ArrayBuffer ? new Uint8Array(row.png) : Uint8Array.from(row.png);
  return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" } });
}
