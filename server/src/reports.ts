/**
 * Anonymous error reports ("Enviar registro"). The launcher sends one only when the person looks at the exact
 * text and ticks a box. No account is read or linked. The IP is used only as a daily HMAC to limit abuse and is
 * erased after 2 days; a report is erased after 30 days, or earlier with its code and erase key.
 *
 * The limit lives inside the INSERT, so an accepted report costs one write and a refused one costs none.
 * It deliberately does not use `rate_limits`.
 */
import { keepTail, scrub, stripControls } from "./reportscrub";
import { settings } from "./settings";
import { ApiError, type Env, json, now, readJson, sha256Hex } from "./util";

export const RETENTION_DAYS = 30;
export const IP_HASH_DAYS = 2;
export const PER_IP_HOUR = 3;
export const PER_IP_DAY = 8;
export const GLOBAL_DAY = 300;
/** What the sections may add up to before cleaning, in UTF-8 bytes. */
export const MAX_SECTIONS_BYTES = 64 * 1024;
/** The request itself (JSON escapes and the other fields included). */
const MAX_REQUEST_CHARS = 80_000;
/** What is kept after cleaning. Cleaning can lengthen a line a little; past this the start is cut. */
const MAX_STORED_BYTES = 96 * 1024;
const MIN_SALT_LENGTH = 16;

const SECTION_NAMES = ["system", "launcher_log", "game_log", "crash"] as const;
const STATUSES = ["new", "seen", "fixed", "ignored"] as const;
const OSES = ["windows", "linux", "macos"] as const;
const SESSIONS = ["wayland", "x11", "none"] as const;
const PKGS = ["appimage", "deb", "rpm", "exe", "dev"] as const;
const KINDS = ["rust", "java", "launcher"] as const;

/** Crockford base32: no I, L, O or U, so a code can be read out loud. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_RE = /^LR-[0-9A-HJKMNP-TV-Z]{8}$/;
const KEY_RE = /^[0-9A-HJKMNP-TV-Z]{20}$/;

const bad = (message: string) => new ApiError(400, "bad_report", message);
const off = () => new ApiError(503, "reports_off", "Error reports are turned off for now.");

const randomChars = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => ALPHABET[b % 32]).join("");

async function hmacHex(keyText: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(keyText), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** 16 hex of HMAC(day salt, ip). The salt is derived from `REPORT_SALT` and the UTC day, so a hash cannot be linked across days. */
export async function ipHash(salt: string, ip: string, at: number): Promise<string> {
  const daySalt = await hmacHex(salt, `day:${Math.floor(at / 86400)}`);
  return (await hmacHex(daySalt, ip)).slice(0, 16);
}

const bytesOf = (s: string) => new TextEncoder().encode(s).length;

/** Optional short text. `re` limits what is accepted; free text goes through the cleaning instead. */
function text(v: unknown, name: string, max: number, re?: RegExp): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") throw bad(`${name} must be text.`);
  const s = stripControls(v).replace(/\n/g, " ").trim();
  if (!s) return null;
  if (s.length > max) throw bad(`${name} is longer than ${max}.`);
  if (re && !re.test(s)) throw bad(`${name} does not look right.`);
  return re ? s : scrub(s);
}

function pick<T extends string>(v: unknown, name: string, allowed: readonly T[], required: boolean): T | null {
  if (v === undefined || v === null) {
    if (required) throw bad(`${name} is required.`);
    return null;
  }
  if (typeof v !== "string" || !allowed.includes(v as T)) throw bad(`${name} must be one of: ${allowed.join(", ")}.`);
  return v as T;
}

interface Parsed {
  launcherVersion: string;
  os: string;
  osVersion: string | null;
  arch: string;
  distro: string | null;
  session: string | null;
  pkg: string | null;
  lang: string;
  kind: string;
  reason: string | null;
  exitCode: number | null;
  mcVersion: string | null;
  clientTag: string | null;
  gpu: string | null;
  comment: string | null;
  body: string;
}

/** Strict, with an allow-list of fields: anything else in the request is ignored, never stored. */
export function parseReport(b: Record<string, unknown>): Parsed {
  if (b.schema !== 1) throw bad("schema must be 1.");
  if (b.consent !== true) throw new ApiError(400, "consent_required", "The person has to agree to send the report.");
  const launcherVersion = typeof b.launcherVersion === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}(-[0-9A-Za-z.-]{1,20})?$/.test(b.launcherVersion) ? b.launcherVersion : null;
  if (!launcherVersion) throw bad("launcherVersion looks like 1.2.3.");
  const arch = text(b.arch, "arch", 16, /^[A-Za-z0-9_.-]{1,16}$/);
  if (!arch) throw bad("arch is required.");
  const exitCode = b.exitCode === undefined || b.exitCode === null ? null : b.exitCode;
  if (exitCode !== null && (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < -2147483648 || exitCode > 2147483647)) throw bad("exitCode must be a 32-bit integer.");

  if (!Array.isArray(b.sections) || b.sections.length < 1 || b.sections.length > SECTION_NAMES.length) throw bad(`sections is a list of 1-${SECTION_NAMES.length}.`);
  const seen = new Set<string>();
  const parts: string[] = [];
  let raw = 0;
  for (const s of b.sections as unknown[]) {
    const o = s && typeof s === "object" && !Array.isArray(s) ? (s as Record<string, unknown>) : null;
    const name = o ? pick(o.name, "section name", SECTION_NAMES, true) : null;
    if (!o || !name || typeof o.text !== "string") throw bad("Each section is {name, text}.");
    if (seen.has(name)) throw bad("A section name appears twice.");
    seen.add(name);
    raw += bytesOf(o.text);
    parts.push(`=== ${name} ===\n${scrub(stripControls(o.text)).trimEnd()}\n`);
  }
  if (raw > MAX_SECTIONS_BYTES) throw new ApiError(413, "too_large", "The report is too large.");
  const comment = typeof b.comment === "string" ? stripControls(b.comment).trim() : b.comment === undefined || b.comment === null ? "" : null;
  if (comment === null) throw bad("comment must be text.");
  if (comment.length > 500) throw bad("comment is longer than 500.");

  return {
    launcherVersion,
    os: pick(b.os, "os", OSES, true)!,
    osVersion: text(b.osVersion, "osVersion", 64),
    arch,
    distro: text(b.distro, "distro", 48, /^[A-Za-z0-9 ._+-]{1,48}$/),
    session: pick(b.session, "session", SESSIONS, false),
    pkg: pick(b.pkg, "pkg", PKGS, false),
    lang: pick(b.lang, "lang", ["es", "en"] as const, true)!,
    kind: pick(b.kind, "kind", KINDS, true)!,
    reason: text(b.reason, "reason", 40, /^[a-z_]{3,40}$/),
    exitCode: exitCode as number | null,
    mcVersion: text(b.mcVersion, "mcVersion", 16, /^[A-Za-z0-9._+-]{1,16}$/),
    clientTag: text(b.clientTag, "clientTag", 40, /^[A-Za-z0-9._+-]{1,40}$/),
    gpu: text(b.gpu, "gpu", 200),
    comment: comment ? scrub(comment) : null,
    body: keepTail(parts.join("\n"), MAX_STORED_BYTES),
  };
}

const COLUMNS = `code, erase_hash, created_at, ip_hash, launcher_version, os, os_version, arch, distro, session, pkg, lang, kind, reason, exit_code, mc_version, client_tag, gpu, comment, body, body_bytes`;

/** One statement: the report goes in only when none of the three limits is used up. */
const INSERT = `INSERT INTO reports (${COLUMNS})
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21
   WHERE (SELECT COUNT(*) FROM reports WHERE ip_hash = ?4 AND created_at > ?3 - 3600) < ${PER_IP_HOUR}
     AND (SELECT COUNT(*) FROM reports WHERE ip_hash = ?4 AND created_at > ?3 - 86400) < ${PER_IP_DAY}
     AND (SELECT COUNT(*) FROM reports WHERE created_at > ?3 - 86400) < ${GLOBAL_DAY}`;

/** Only runs after a refusal, to tell the person how long to wait. */
async function waitSeconds(env: Env, hash: string, t: number): Promise<number> {
  const r = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM reports WHERE ip_hash = ?1 AND created_at > ?2 - 3600) AS hourN,
            (SELECT MIN(created_at) FROM reports WHERE ip_hash = ?1 AND created_at > ?2 - 3600) AS hourFirst,
            (SELECT COUNT(*) FROM reports WHERE ip_hash = ?1 AND created_at > ?2 - 86400) AS dayN,
            (SELECT MIN(created_at) FROM reports WHERE ip_hash = ?1 AND created_at > ?2 - 86400) AS dayFirst,
            (SELECT MIN(created_at) FROM reports WHERE created_at > ?2 - 86400) AS allFirst`,
  )
    .bind(hash, t)
    .first<{ hourN: number; hourFirst: number | null; dayN: number; dayFirst: number | null; allFirst: number | null }>();
  const waits: number[] = [];
  if (r?.hourN! >= PER_IP_HOUR && r?.hourFirst) waits.push(r.hourFirst + 3600 - t);
  if (r?.dayN! >= PER_IP_DAY && r?.dayFirst) waits.push(r.dayFirst + 86400 - t);
  if (!waits.length && r?.allFirst) waits.push(r.allFirst + 86400 - t);
  return Math.min(86400, Math.max(60, ...(waits.length ? waits : [3600])));
}

/** `POST /v1/reports`. No Authorization is read: an account is never linked to a report. */
export async function create(req: Request, env: Env): Promise<Response> {
  // The launcher sends from Rust. A browser always adds Origin, so this only stops casual abuse from web pages.
  if (req.headers.has("origin")) throw new ApiError(403, "browser_not_allowed", "Reports are sent from the launcher.");
  const salt = env.REPORT_SALT;
  if (!salt || salt.length < MIN_SALT_LENGTH || !(await settings(env)).features.reports) throw off();
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_REQUEST_CHARS * 3) throw new ApiError(413, "too_large", "Request body is too large.");
  const p = parseReport(await readJson(req, MAX_REQUEST_CHARS));

  const t = now();
  const hash = await ipHash(salt, req.headers.get("cf-connecting-ip") ?? "local", t);
  const eraseKey = randomChars(20);
  const eraseHash = await sha256Hex(eraseKey);
  const bodyBytes = bytesOf(p.body);

  for (let attempt = 0; attempt < 2; attempt++) {
    const code = `LR-${randomChars(8)}`;
    try {
      const r = await env.DB.prepare(INSERT)
        .bind(code, eraseHash, t, hash, p.launcherVersion, p.os, p.osVersion, p.arch, p.distro, p.session, p.pkg, p.lang, p.kind, p.reason, p.exitCode, p.mcVersion, p.clientTag, p.gpu, p.comment, p.body, bodyBytes)
        .run();
      if (!r.meta.changes) {
        const retryAfterSec = await waitSeconds(env, hash, t);
        throw new ApiError(429, "rate_limited", "You sent several reports already. Try again later.", { retryAfterSec });
      }
      return json({ code, eraseKey, retentionDays: RETENTION_DAYS }, 201);
    } catch (e) {
      // A clash of random codes is the only expected failure: try one more.
      if (e instanceof ApiError || attempt === 1 || !/UNIQUE/i.test(String((e as Error)?.message) + String((e as Error)?.cause))) throw e;
    }
  }
  throw new ApiError(500, "internal", "Something went wrong.");
}

/** `DELETE /v1/reports/:code` with the key from the receipt. A wrong code or key looks the same: nothing to probe. */
export async function erase(req: Request, env: Env, code: string): Promise<Response> {
  if (req.headers.has("origin")) throw new ApiError(403, "browser_not_allowed", "Reports are erased from the launcher.");
  const key = (req.headers.get("x-erase-key") ?? "").toUpperCase();
  const c = code.toUpperCase();
  if (!CODE_RE.test(c) || !KEY_RE.test(key)) throw new ApiError(404, "not_found", "No report matches that code and key.");
  const r = await env.DB.prepare("DELETE FROM reports WHERE code = ? AND erase_hash = ?").bind(c, await sha256Hex(key)).run();
  if (!r.meta.changes) throw new ApiError(404, "not_found", "No report matches that code and key.");
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/** Daily: reports leave after 30 days; the abuse hash after 2. */
export async function cleanup(env: Env): Promise<void> {
  const t = now();
  await env.DB.prepare("DELETE FROM reports WHERE created_at < ?").bind(t - RETENTION_DAYS * 86400).run();
  await env.DB.prepare("UPDATE reports SET ip_hash = NULL WHERE ip_hash IS NOT NULL AND created_at < ?").bind(t - IP_HASH_DAYS * 86400).run();
}

/* ---------------- admin ---------------- */

const ROW = `id, code, created_at AS createdAt, kind, reason, exit_code AS exitCode, os, distro, launcher_version AS launcherVersion, mc_version AS mcVersion, status, body_bytes AS bodyBytes`;
const FULL = `${ROW}, os_version AS osVersion, arch, session, pkg, client_tag AS clientTag, gpu, comment, lang, note, body`;

export async function adminList(env: Env, q: URLSearchParams): Promise<Response> {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const status = q.get("status");
  if (status) {
    if (!STATUSES.includes(status as (typeof STATUSES)[number])) throw bad(`status is one of: ${STATUSES.join(", ")}.`);
    where.push("status = ?");
    args.push(status);
  }
  const reason = q.get("reason");
  if (reason) {
    if (!/^[a-z_]{3,40}$/.test(reason)) throw bad("reason does not look right.");
    where.push("reason = ?");
    args.push(reason);
  }
  const os = q.get("os");
  if (os) {
    if (!OSES.includes(os as (typeof OSES)[number])) throw bad(`os is one of: ${OSES.join(", ")}.`);
    where.push("os = ?");
    args.push(os);
  }
  const code = (q.get("q") ?? "").trim().toUpperCase();
  if (code) {
    if (!CODE_RE.test(code)) throw bad("q is a report code: LR- and 8 characters.");
    where.push("code = ?");
    args.push(code);
  }
  const before = Math.max(0, Math.floor(Number(q.get("before"))) || 0);
  if (before) {
    where.push("id < ?");
    args.push(before);
  }
  const since = now() - 7 * 86400;
  const facet = (col: string) => env.DB.prepare(`SELECT COALESCE(${col}, '') AS k, COUNT(*) AS n FROM reports WHERE created_at > ?1 GROUP BY k ORDER BY n DESC, k LIMIT 10`).bind(since);
  const [list, byReason, byOs, byVersion] = await env.DB.batch<{ k: string; n: number }>([
    env.DB.prepare(`SELECT ${ROW} FROM reports ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT 50`).bind(...args),
    facet("reason"),
    facet("os"),
    facet("launcher_version"),
  ]);
  const pairs = (r: { results: { k: string; n: number }[] }) => r.results.map((x) => [x.k, x.n]);
  return json({ reports: list!.results, facets: { reason: pairs(byReason!), os: pairs(byOs!), launcherVersion: pairs(byVersion!) } });
}

export async function adminGet(env: Env, id: number): Promise<Response> {
  const row = await env.DB.prepare(`SELECT ${FULL} FROM reports WHERE id = ?`).bind(id).first();
  if (!row) throw new ApiError(404, "not_found", "That report does not exist.");
  return json(row);
}

/** Returns what changed as a compact note for the audit record. */
export async function adminPatch(req: Request, env: Env, id: number): Promise<{ response: Response; note: string }> {
  const body = await readJson(req, 2048);
  const sets: string[] = [];
  const args: (string | null)[] = [];
  const notes: string[] = [];
  if (body.status !== undefined) {
    if (typeof body.status !== "string" || !STATUSES.includes(body.status as (typeof STATUSES)[number])) throw bad(`status is one of: ${STATUSES.join(", ")}.`);
    sets.push("status = ?");
    args.push(body.status);
    notes.push(`status=${body.status}`);
  }
  if (body.note !== undefined) {
    if (body.note !== null && typeof body.note !== "string") throw bad("note is text, or null.");
    const note = body.note === null ? "" : stripControls(body.note).trim();
    if (note.length > 500) throw bad("note is longer than 500.");
    sets.push("note = ?");
    args.push(note || null);
    notes.push(note ? "note=set" : "note=cleared");
  }
  if (!sets.length) throw bad("Send status and/or note.");
  const r = await env.DB.prepare(`UPDATE reports SET ${sets.join(", ")} WHERE id = ?`).bind(...args, id).run();
  if (!r.meta.changes) throw new ApiError(404, "not_found", "That report does not exist.");
  const row = await env.DB.prepare(`SELECT ${ROW} FROM reports WHERE id = ?`).bind(id).first();
  return { response: json(row), note: notes.join(" ") };
}

export async function adminDelete(env: Env, id: number): Promise<void> {
  const r = await env.DB.prepare("DELETE FROM reports WHERE id = ?").bind(id).run();
  if (!r.meta.changes) throw new ApiError(404, "not_found", "That report does not exist.");
}
