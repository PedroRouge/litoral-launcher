export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  /** Secret that lets the very first account (the admin) register while there are no users yet. */
  SETUP_CODE?: string;
  /** "true" lets anyone sign up with just a username and password; otherwise an invite code is required. */
  OPEN_REGISTRATION?: string;
  /** RSA key pair (PEM) used to sign profile properties for authlib-injector. Generate with `npm run gen-keys`. */
  YGG_PRIVATE_KEY?: string;
  YGG_PUBLIC_KEY?: string;
  /** Secret: CurseForge API key, used only by the /cf proxy so players never need their own. */
  CURSEFORGE_API_KEY?: string;
  /** Secret shared with the relay program; signs the short-lived tickets of POST /v1/relay/ticket. */
  RELAY_SECRET?: string;
  /** Public host:port of the relay's control port, handed to the launcher with each ticket. */
  RELAY_ADDR?: string;
  /** Supabase project that stores chat files. */
  SUPABASE_URL?: string;
  /** Secret (`sb_secret_…` or legacy `service_role` JWT). Without it chat works and files are off. */
  SUPABASE_SERVICE_KEY?: string;
  /** Secrets of the LiveKit project that relays voice when a direct connection fails. Without them voice stays direct. */
  LIVEKIT_URL?: string;
  LIVEKIT_API_KEY?: string;
  LIVEKIT_API_SECRET?: string;
  /** Secret (16+ characters) that derives the daily hash of an IP in error reports. Without it reports answer 503 reports_off. */
  REPORT_SALT?: string;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public extra?: Record<string, unknown>) {
    super(message);
  }
}

export const now = () => Math.floor(Date.now() / 1000);

export function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "strict-transport-security": "max-age=31536000", "referrer-policy": "no-referrer", ...headers },
  });
}

/** Reads a body as text, giving up as soon as it passes `maxBytes` instead of buffering all of it. */
async function readTextCapped(req: Request, maxBytes: number): Promise<string> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes * 4) throw new ApiError(413, "too_large", "Request body is too large.");
  if (!req.body) return "";
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    // maxBytes counts characters (as before); a character is at most 4 bytes, so this only stops the clearly too big.
    if (bytes > maxBytes * 4) {
      await reader.cancel();
      throw new ApiError(413, "too_large", "Request body is too large.");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

export async function readJson(req: Request, maxBytes = 4096): Promise<Record<string, unknown>> {
  const text = await readTextCapped(req, maxBytes);
  if (text.length > maxBytes) throw new ApiError(413, "too_large", "Request body is too large.");
  try {
    const v = JSON.parse(text || "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new ApiError(400, "bad_json", "Body must be a JSON object.");
}

const b64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// Cloudflare Workers caps PBKDF2 at 100,000 iterations.
const PBKDF2_ITERATIONS = 100_000;

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iter, salt, hash] = stored.split("$");
  if (scheme !== "pbkdf2" || !iter || !salt || !hash) return false;
  const got = new Uint8Array(await pbkdf2(password, unb64(salt), Number(iter)));
  const want = unb64(hash);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i]! ^ want[i]!;
  return diff === 0;
}

/** Compares a secret in constant time: both sides are hashed first so neither length nor content shows in the timing. */
export async function secretEquals(given: unknown, secret: string): Promise<boolean> {
  if (typeof given !== "string") return false;
  const [a, b] = await Promise.all([sha256Hex(given), sha256Hex(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function newToken(): string {
  return b64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(s: string | Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", typeof s === "string" ? new TextEncoder().encode(s) : s);
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Fixed window counter. Throws 429 once `limit` hits in `windowSec` are used up. */
export async function rateLimit(env: Env, key: string, limit: number, windowSec: number): Promise<void> {
  const t = now();
  const row = await env.DB.prepare("SELECT window_start, count FROM rate_limits WHERE key = ?").bind(key).first<{ window_start: number; count: number }>();
  if (!row || t - row.window_start >= windowSec) {
    await env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = 1").bind(key, t).run();
    return;
  }
  if (row.count >= limit) throw new ApiError(429, "rate_limited", "Too many attempts. Try again in a minute.");
  await env.DB.prepare("UPDATE rate_limits SET count = count + 1 WHERE key = ?").bind(key).run();
}

/**
 * The same counter as `rateLimit`, split in two so the happy path can cost no write.
 * `rateLimitCheck` only reads (1 D1 read) and throws 429 when the window is used up.
 */
export async function rateLimitCheck(env: Env, key: string, limit: number, windowSec: number): Promise<void> {
  const row = await env.DB.prepare("SELECT window_start, count FROM rate_limits WHERE key = ?").bind(key).first<{ window_start: number; count: number }>();
  if (row && now() - row.window_start < windowSec && row.count >= limit) throw new ApiError(429, "rate_limited", "Too many attempts. Try again in a minute.");
}

/** Records one hit in a single statement (1 D1 write, no read), opening a new window when the old one is over. */
export async function rateLimitHit(env: Env, key: string, windowSec: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?1, ?2, 1)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN ?2 - window_start >= ?3 THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN ?2 - window_start >= ?3 THEN ?2 ELSE window_start END`,
  )
    .bind(key, now(), windowSec)
    .run();
}

/** Host name (as a tunnel gives it) with an optional port. Nothing else is ever shown to a friend or passed to the game. */
const ADDRESS_RE = /^[a-z0-9]([a-z0-9.-]{0,78}[a-z0-9])?(:\d{1,5})?$/;

export function parseAddress(v: unknown): string {
  const address = typeof v === "string" ? v.trim().toLowerCase() : "";
  const port = address.split(":")[1];
  if (!ADDRESS_RE.test(address) || (port && (Number(port) < 1 || Number(port) > 65535))) {
    throw new ApiError(400, "bad_address", "That is not a valid server address.");
  }
  return address;
}

export const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

export function parseEmail(v: unknown): string | null {
  if (v == null || v === "") return null;
  if (typeof v !== "string" || v.length > 254 || !EMAIL_RE.test(v)) throw new ApiError(400, "bad_email", "That email does not look right.");
  return v.trim();
}

export const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

export function parseUsername(v: unknown): string {
  if (typeof v !== "string" || !USERNAME_RE.test(v)) {
    throw new ApiError(400, "bad_username", "Username must be 3-16 characters: letters, numbers or underscore.");
  }
  return v;
}

export function parsePassword(v: unknown): string {
  if (typeof v !== "string" || v.length < 8 || v.length > 128) {
    throw new ApiError(400, "bad_password", "Password must be 8-128 characters.");
  }
  return v;
}
