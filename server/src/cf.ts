import { ApiError, type Env, now, rateLimit, sha256Hex } from "./util";

/**
 * CurseForge proxy. The CurseForge API key lives only here, as the secret CURSEFORGE_API_KEY, so friends can
 * browse mods and modpacks without creating a key of their own. A caller proves who it is with its Litoral
 * token (a launcher access token or a website session) in `x-api-key`, the header the launcher already sends.
 * Only the calls the launcher makes are forwarded; everything else is a 404.
 */
const UPSTREAM = "https://api.curseforge.com/v1";
const ALLOWED: ReadonlyArray<readonly [string, RegExp]> = [
  ["GET", /^\/games\/432$/],
  ["GET", /^\/mods\/search$/],
  ["GET", /^\/mods\/\d{1,10}$/],
  ["GET", /^\/mods\/\d{1,10}\/(?:description|files)$/],
  ["GET", /^\/mods\/\d{1,10}\/files\/\d{1,10}(?:\/download-url)?$/],
  ["POST", /^\/mods$/],
  ["POST", /^\/mods\/files$/],
];
const MAX_BODY = 64 * 1024;
const MAX_QUERY = 1500;

async function callerId(env: Env, token: string): Promise<number> {
  const hash = await sha256Hex(token);
  const t = now();
  const ygg = await env.DB.prepare("SELECT user_id AS id FROM ygg_tokens WHERE token_hash = ? AND expires_at > ?").bind(hash, t).first<{ id: number }>();
  if (ygg) return ygg.id;
  const web = await env.DB.prepare("SELECT user_id AS id FROM sessions WHERE token_hash = ? AND expires_at > ?").bind(hash, t).first<{ id: number }>();
  if (web) return web.id;
  throw new ApiError(401, "unauthorized", "Sign in to Litoral again.");
}

export async function proxy(req: Request, env: Env, rest: string): Promise<Response> {
  if (!ALLOWED.some(([m, re]) => m === req.method && re.test(rest))) throw new ApiError(404, "not_found", "Not found.");
  const token = (req.headers.get("x-api-key") ?? "").trim();
  if (!token || token.length > 200) throw new ApiError(401, "unauthorized", "Sign in to Litoral first.");
  const userId = await callerId(env, token);
  if (!env.CURSEFORGE_API_KEY) throw new ApiError(503, "cf_unavailable", "The mod catalog is not set up on this server yet.");
  await rateLimit(env, `cf:${userId}`, 600, 600);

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
