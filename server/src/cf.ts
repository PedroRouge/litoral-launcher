import { ApiError, type Env, now, rateLimit, sha256Hex } from "./util";

/**
 * CurseForge proxy. The CurseForge API key lives only here, as the secret CURSEFORGE_API_KEY, so friends can
 * browse mods and modpacks with no account and no key of their own. A Litoral token in `x-api-key` (the header
 * the launcher already sends) earns a higher per-account limit; anyone else is limited per address. Only the
 * calls the launcher makes are forwarded; everything else is a 404.
 */
const clientIp = (req: Request) => req.headers.get("cf-connecting-ip") ?? "local";
const UPSTREAM = "https://api.curseforge.com/v1";
const ALLOWED: ReadonlyArray<readonly [string, RegExp]> = [
  ["GET", /^\/games\/432$/],
  ["GET", /^\/mods\/search$/],
  ["GET", /^\/mods\/\d{1,10}$/],
  ["GET", /^\/mods\/\d{1,10}\/(?:description|files)$/],
  ["GET", /^\/mods\/\d{1,10}\/files\/\d{1,10}(?:\/download-url)?$/],
  ["POST", /^\/mods$/],
  ["POST", /^\/mods\/files$/],
  // Recognises the mods of a shared server, so they are referenced instead of re-uploaded.
  ["POST", /^\/fingerprints$/],
];
const MAX_BODY = 64 * 1024;
const MAX_QUERY = 1500;

/** The signed-in account behind a token, or null for anyone else (anonymous callers are allowed, with tighter limits). */
async function callerId(env: Env, token: string): Promise<number | null> {
  if (!token || token.length > 200) return null;
  const hash = await sha256Hex(token);
  const t = now();
  const ygg = await env.DB.prepare("SELECT t.user_id AS id FROM ygg_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?1 AND t.expires_at > ?2 AND (u.blocked_until IS NULL OR (u.blocked_until <> 0 AND u.blocked_until <= ?2))").bind(hash, t).first<{ id: number }>();
  if (ygg) return ygg.id;
  const web = await env.DB.prepare("SELECT s.user_id AS id FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1 AND s.expires_at > ?2 AND (u.blocked_until IS NULL OR (u.blocked_until <> 0 AND u.blocked_until <= ?2))").bind(hash, t).first<{ id: number }>();
  return web ? web.id : null;
}

export async function proxy(req: Request, env: Env, rest: string): Promise<Response> {
  if (!ALLOWED.some(([m, re]) => m === req.method && re.test(rest))) throw new ApiError(404, "not_found", "Not found.");
  if (!env.CURSEFORGE_API_KEY) throw new ApiError(503, "cf_unavailable", "The mod catalog is not set up on this server yet.");
  const userId = await callerId(env, (req.headers.get("x-api-key") ?? "").trim());
  // Nobody needs an account to browse mods; the limits keep the shared key from being drained.
  if (userId !== null) await rateLimit(env, `cf:${userId}`, 600, 600);
  else await rateLimit(env, `cf:ip:${clientIp(req)}`, 300, 600);
  await rateLimit(env, "cf:all", 40000, 86400);

  const search = new URL(req.url).search;
  if (search.length > MAX_QUERY) throw new ApiError(414, "too_long", "Query is too long.");
  let body: string | undefined;
  if (req.method === "POST") {
    body = await req.text();
    if (body.length > MAX_BODY) throw new ApiError(413, "too_large", "Request body is too large.");
  }
  const upstream = await fetch(UPSTREAM + rest + search, {
    method: req.method,
    headers: { "x-api-key": env.CURSEFORGE_API_KEY, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body,
  });
  if (upstream.status === 401 || upstream.status === 403) {
    console.error("CurseForge rejected the server key", upstream.status);
    throw new ApiError(503, "cf_unavailable", "The mod catalog is temporarily unavailable.");
  }
  const headers = new Headers({ "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "private, max-age=60" });
  const retry = upstream.headers.get("retry-after");
  if (retry) headers.set("retry-after", retry);
  return new Response(upstream.body, { status: upstream.status, headers });
}
