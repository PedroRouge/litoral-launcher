/**
 * Yggdrasil-compatible authentication server, so the game (through authlib-injector) can sign in with a
 * Litoral account and show skins. Spec: https://github.com/yushijinhun/authlib-injector (wiki/src/en).
 * Mounted under /yggdrasil/, which is the "API root" handed to authlib-injector.
 */
import { BLOCK_COLUMNS, blockedMessage, isBlocked, type Blockable } from "./sanctions";
import { ApiError, type Env, USERNAME_RE, newToken, now, rateLimit, sha256Hex, verifyPassword } from "./util";

const TOKEN_TTL = 15 * 24 * 3600;
const MAX_TOKENS = 10;
const JOIN_TTL = 30;

class YggError extends Error {
  constructor(public status: number, public error: string, message: string) {
    super(message);
  }
}
const forbiddenToken = () => new YggError(403, "ForbiddenOperationException", "Invalid token.");
const badCredentials = () => new YggError(403, "ForbiddenOperationException", "Invalid credentials. Invalid username or password.");

/** The sanction and its reason, told to the person in the game's own error shape. */
function requireAllowed(u: Blockable): void {
  if (isBlocked(u)) throw new YggError(403, "ForbiddenOperationException", blockedMessage(u));
}

const j = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const noContent = () => new Response(null, { status: 204 });

interface UserRow {
  id: number;
  username: string;
  uuid: string | null;
}

async function ensureUuid(env: Env, u: UserRow): Promise<string> {
  if (u.uuid) return u.uuid;
  const uuid = crypto.randomUUID().replaceAll("-", "");
  await env.DB.prepare("UPDATE users SET uuid = ? WHERE id = ? AND uuid IS NULL").bind(uuid, u.id).run();
  return (await env.DB.prepare("SELECT uuid FROM users WHERE id = ?").bind(u.id).first<{ uuid: string }>())!.uuid;
}

const userId = (uuid: string) => sha256Hex(`user:${uuid}`).then((h) => h.slice(0, 32));

/* ---------------- signing ---------------- */

let signingKey: { pem: string; key: CryptoKey } | undefined;

function pemToDer(pem: string): Uint8Array {
  const b64 = pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

async function sign(env: Env, text: string): Promise<string> {
  if (!env.YGG_PRIVATE_KEY) throw new YggError(500, "InternalError", "The server has no signing key configured.");
  if (signingKey?.pem !== env.YGG_PRIVATE_KEY) {
    const key = await crypto.subtle.importKey("pkcs8", pemToDer(env.YGG_PRIVATE_KEY), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" }, false, ["sign"]);
    signingKey = { pem: env.YGG_PRIVATE_KEY, key };
  }
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signingKey.key, new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

const b64utf8 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

/** Profile as the client expects it. `signed` adds the RSA signature authlib-injector verifies. */
async function profile(env: Env, origin: string, u: UserRow, opts: { properties: boolean; signed?: boolean }) {
  const id = await ensureUuid(env, u);
  const base: { id: string; name: string; properties?: unknown[] } = { id, name: u.username };
  if (!opts.properties) return base;
  const skin = await env.DB.prepare("SELECT hash, model FROM skins WHERE user_id = ?").bind(u.id).first<{ hash: string; model: string }>();
  const textures: Record<string, unknown> = {};
  if (skin) textures.SKIN = { url: `${origin}/textures/${skin.hash}`, ...(skin.model === "slim" ? { metadata: { model: "slim" } } : {}) };
  const value = b64utf8(JSON.stringify({ timestamp: Date.now(), profileId: id, profileName: u.username, textures }));
  const prop: Record<string, string> = { name: "textures", value };
  if (opts.signed) prop.signature = await sign(env, value);
  base.properties = [prop];
  return base;
}

/* ---------------- tokens ---------------- */

async function issueToken(env: Env, userId_: number, clientToken: string): Promise<string> {
  const accessToken = newToken();
  const t = now();
  // Keep the newest MAX_TOKENS - 1, then add one.
  await env.DB.prepare(
    "DELETE FROM ygg_tokens WHERE user_id = ?1 AND token_hash NOT IN (SELECT token_hash FROM ygg_tokens WHERE user_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2)",
  ).bind(userId_, MAX_TOKENS - 1).run();
  await env.DB.prepare("INSERT INTO ygg_tokens (token_hash, client_token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(accessToken), clientToken, userId_, t, t + TOKEN_TTL).run();
  return accessToken;
}

async function findToken(env: Env, accessToken: unknown, clientToken?: unknown) {
  if (typeof accessToken !== "string" || !accessToken) throw forbiddenToken();
  const row = await env.DB.prepare(
    `SELECT t.token_hash, t.client_token, u.id AS id, u.username AS username, u.uuid AS uuid, ${BLOCK_COLUMNS}
       FROM ygg_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND t.expires_at > ?`,
  ).bind(await sha256Hex(accessToken), now()).first<UserRow & Blockable & { token_hash: string; client_token: string }>();
  if (!row) throw forbiddenToken();
  if (typeof clientToken === "string" && clientToken !== row.client_token) throw forbiddenToken();
  requireAllowed(row);
  return row;
}

async function body(req: Request): Promise<Record<string, any>> {
  const text = await req.text();
  if (text.length > 8192) throw new YggError(413, "IllegalArgumentException", "Request body is too large.");
  try {
    const v = JSON.parse(text || "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
    if (Array.isArray(v)) return { list: v };
  } catch { /* fall through */ }
  throw new YggError(400, "IllegalArgumentException", "Body must be JSON.");
}

async function loginRow(env: Env, req: Request, username: unknown, password: unknown): Promise<UserRow> {
  if (typeof username !== "string" || typeof password !== "string") throw badCredentials();
  // Only a real name becomes a rate-limit key: a stranger cannot fill D1 with made-up keys of any size.
  if (!USERNAME_RE.test(username)) throw badCredentials();
  const ip = req.headers.get("cf-connecting-ip") ?? "local";
  // Limits are per account (so a botnet cannot guess one password) and per IP (so one host cannot try many accounts).
  await rateLimit(env, `ygg:user:${username.toLowerCase()}`, 10, 60);
  await rateLimit(env, `ygg:ip:${ip}`, 40, 60);
  const row = await env.DB.prepare(`SELECT u.id, u.username, u.uuid, u.password_hash, u.temp_password_until AS tempUntil, ${BLOCK_COLUMNS} FROM users u WHERE u.username_lower = ?`).bind(username.toLowerCase()).first<UserRow & Blockable & { password_hash: string; tempUntil: number | null }>();
  const ok = await verifyPassword(password, row?.password_hash ?? "pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
  if (!row || !ok) throw badCredentials();
  requireAllowed(row);
  // No game token for a temporary password: it would open the chats.
  if (row.tempUntil != null) throw new YggError(403, "ForbiddenOperationException", "Change your temporary password on the website first.");
  return row;
}

/* ---------------- routes ---------------- */

export async function handle(req: Request, env: Env, rest: string): Promise<Response> {
  try {
    return await route(req, env, rest);
  } catch (e) {
    if (e instanceof YggError) return j({ error: e.error, errorMessage: e.message }, e.status);
    if (e instanceof ApiError) {
      const name = e.status === 429 ? "TooManyRequestsException" : "IllegalArgumentException";
      return j({ error: name, errorMessage: e.message }, e.status);
    }
    console.error(e);
    return j({ error: "InternalError", errorMessage: "Something went wrong." }, 500);
  }
}

async function route(req: Request, env: Env, path: string): Promise<Response> {
  const url = new URL(req.url);
  const origin = url.origin;
  const m = req.method;

  if (path === "" || path === "/") {
    if (m !== "GET") throw new YggError(405, "Method Not Allowed", "Method Not Allowed");
    if (!env.YGG_PUBLIC_KEY) throw new YggError(500, "InternalError", "The server has no signing key configured.");
    return j({
      meta: {
        serverName: "Litoral Launcher",
        implementationName: "litoral-launcher-api",
        implementationVersion: "0.1.0",
        links: { homepage: origin, register: origin },
        "feature.non_email_login": true,
      },
      skinDomains: [url.hostname],
      signaturePublickey: env.YGG_PUBLIC_KEY.trim().replace(/\r/g, "") + "\n",
    });
  }

  if (m === "POST" && path === "/authserver/authenticate") {
    const b = await body(req);
    const u = await loginRow(env, req, b.username, b.password);
    const clientToken = typeof b.clientToken === "string" && b.clientToken ? b.clientToken.slice(0, 128) : crypto.randomUUID().replaceAll("-", "");
    const accessToken = await issueToken(env, u.id, clientToken);
    const p = await profile(env, origin, u, { properties: false });
    // One profile per user, and the user logged in by profile name: bind it straight away.
    return j({
      accessToken, clientToken, availableProfiles: [p], selectedProfile: p,
      ...(b.requestUser ? { user: { id: await userId(p.id), properties: [] } } : {}),
    });
  }

  if (m === "POST" && path === "/authserver/refresh") {
    const b = await body(req);
    const t = await findToken(env, b.accessToken, b.clientToken);
    const own = await ensureUuid(env, t);
    if (b.selectedProfile) throw new YggError(400, "IllegalArgumentException", "Access token already has a profile assigned.");
    await env.DB.prepare("DELETE FROM ygg_tokens WHERE token_hash = ?").bind(t.token_hash).run();
    const accessToken = await issueToken(env, t.id, t.client_token);
    const p = await profile(env, origin, { ...t, uuid: own }, { properties: false });
    return j({ accessToken, clientToken: t.client_token, selectedProfile: p, ...(b.requestUser ? { user: { id: await userId(own), properties: [] } } : {}) });
  }

  if (m === "POST" && path === "/authserver/validate") {
    const b = await body(req);
    await findToken(env, b.accessToken, b.clientToken);
    return noContent();
  }

  if (m === "POST" && path === "/authserver/invalidate") {
    const b = await body(req);
    if (typeof b.accessToken === "string") await env.DB.prepare("DELETE FROM ygg_tokens WHERE token_hash = ?").bind(await sha256Hex(b.accessToken)).run();
    return noContent();
  }

  if (m === "POST" && path === "/authserver/signout") {
    const b = await body(req);
    const u = await loginRow(env, req, b.username, b.password);
    await env.DB.prepare("DELETE FROM ygg_tokens WHERE user_id = ?").bind(u.id).run();
    return noContent();
  }

  if (m === "POST" && path === "/sessionserver/session/minecraft/join") {
    const b = await body(req);
    const t = await findToken(env, b.accessToken);
    const own = await ensureUuid(env, t);
    if (typeof b.serverId !== "string" || !b.serverId || b.serverId.length > 128) throw new YggError(400, "IllegalArgumentException", "Invalid serverId.");
    if (b.selectedProfile !== own) throw forbiddenToken();
    const ip = req.headers.get("cf-connecting-ip") ?? null;
    await env.DB.prepare("DELETE FROM ygg_joins WHERE created_at < ?").bind(now() - JOIN_TTL).run();
    await env.DB.prepare("INSERT OR REPLACE INTO ygg_joins (server_id, user_id, ip, created_at) VALUES (?, ?, ?, ?)").bind(b.serverId, t.id, ip, now()).run();
    return noContent();
  }

  if (m === "GET" && path === "/sessionserver/session/minecraft/hasJoined") {
    const username = url.searchParams.get("username") ?? "";
    const serverId = url.searchParams.get("serverId") ?? "";
    const ip = url.searchParams.get("ip");
    const row = await env.DB.prepare(
      `SELECT j.ip AS ip, u.id AS id, u.username AS username, u.uuid AS uuid FROM ygg_joins j JOIN users u ON u.id = j.user_id
        WHERE j.server_id = ?1 AND j.created_at >= ?2 AND u.username_lower = ?3
          AND (u.blocked_until IS NULL OR (u.blocked_until <> 0 AND u.blocked_until <= ?4))`,
    ).bind(serverId, now() - JOIN_TTL, username.toLowerCase(), now()).first<UserRow & { ip: string | null }>();
    if (!row || (ip && row.ip && ip !== row.ip)) return noContent();
    await env.DB.prepare("DELETE FROM ygg_joins WHERE server_id = ?").bind(serverId).run();
    return j(await profile(env, origin, row, { properties: true, signed: true }));
  }

  const pm = /^\/sessionserver\/session\/minecraft\/profile\/([0-9a-fA-F]{32})$/.exec(path);
  if (m === "GET" && pm) {
    const u = await env.DB.prepare("SELECT id, username, uuid FROM users WHERE uuid = ?").bind(pm[1]!.toLowerCase()).first<UserRow>();
    if (!u) return noContent();
    // Spec default is unsigned=true: only sign when asked.
    return j(await profile(env, origin, u, { properties: true, signed: url.searchParams.get("unsigned") === "false" }));
  }

  // Minecraft 1.21+ (authlib 6+) looks players up under /minecraft/profile/lookup: whitelist and op need it.
  // authlib-injector sends it to /api/...; the minecraftservices prefix is the same route under its own host name.
  // `/api/users/profiles/minecraft/<name>` is the same lookup under the older Mojang name (the Rust client uses it
  // for players whose server-side profile has no textures). Reads only.
  const byName = /^\/(?:api|minecraftservices)\/(?:minecraft\/profile\/lookup\/name|users\/profiles\/minecraft)\/([A-Za-z0-9_]{1,16})$/.exec(path);
  if (m === "GET" && byName) {
    const u = await env.DB.prepare("SELECT id, username, uuid FROM users WHERE username_lower = ?").bind(byName[1]!.toLowerCase()).first<UserRow>();
    if (!u) throw new YggError(404, "Not Found", "Not Found");
    return j(await profile(env, origin, u, { properties: false }));
  }

  if (m === "POST" && (path === "/api/profiles/minecraft" || /^\/(?:api|minecraftservices)\/minecraft\/profile\/lookup\/bulk\/byname$/.test(path))) {
    const b = await body(req);
    const names = Array.isArray(b.list) ? b.list.filter((n: unknown): n is string => typeof n === "string").slice(0, 10) : [];
    if (!names.length) return j([]);
    const { results } = await env.DB.prepare(`SELECT id, username, uuid FROM users WHERE username_lower IN (${names.map(() => "?").join(",")})`).bind(...names.map((n) => n.toLowerCase())).all<UserRow>();
    return j(await Promise.all(results.map((u) => profile(env, origin, u, { properties: false }))));
  }

  throw new YggError(404, "Not Found", "Not Found");
}
