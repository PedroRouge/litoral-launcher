import type { AuthUser } from "./auth";
import { ApiError, type Env, json, now, rateLimit, sha256Hex } from "./util";

const MAX_BYTES = 16 * 1024;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Accepts only real PNGs of the two sizes Minecraft uses. Reads width/height from the IHDR chunk. */
export function validateSkinPng(bytes: Uint8Array): void {
  if (bytes.length < 33 || !PNG_SIG.every((b, i) => bytes[i] === b)) throw new ApiError(400, "bad_skin", "That file is not a PNG image.");
  if (String.fromCharCode(...bytes.slice(12, 16)) !== "IHDR") throw new ApiError(400, "bad_skin", "That file is not a valid PNG.");
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w = v.getUint32(16);
  const h = v.getUint32(20);
  if (w !== 64 || (h !== 64 && h !== 32)) throw new ApiError(400, "bad_skin_size", `Skins must be 64x64 (or legacy 64x32). This one is ${w}x${h}.`);
}

export async function upload(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `skin:${user.id}`, 20, 3600);
  const model = new URL(req.url).searchParams.get("model") ?? "classic";
  if (model !== "classic" && model !== "slim") throw new ApiError(400, "bad_model", "model must be classic or slim.");
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BYTES) throw new ApiError(413, "skin_too_large", "Skin file is too large (16 KB max).");
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw new ApiError(413, "skin_too_large", "Skin file is too large (16 KB max).");
  validateSkinPng(bytes);
  const hash = await sha256Hex(bytes);
  await env.DB.prepare(
    "INSERT INTO skins (user_id, model, hash, png, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET model = excluded.model, hash = excluded.hash, png = excluded.png, updated_at = excluded.updated_at",
  )
    .bind(user.id, model, hash, bytes, now())
    .run();
  return json({ hash, model, url: `/skins/${hash}.png` });
}

export async function mine(env: Env, user: AuthUser): Promise<Response> {
  const row = await env.DB.prepare("SELECT hash, model, updated_at AS updatedAt FROM skins WHERE user_id = ?").bind(user.id).first<{ hash: string; model: string; updatedAt: number }>();
  return json({ skin: row ? { ...row, url: `/skins/${row.hash}.png` } : null });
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
