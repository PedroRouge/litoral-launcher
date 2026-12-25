/**
 * Admin tools. Nothing here reads or returns messages, files, worlds or IP addresses: only account names,
 * community names, who is in them and totals.
 */
import { audit, list as auditEntries } from "./audit";
import type { AuthUser } from "./auth";
import { cleanup as chatCleanup, USER_QUOTA_BYTES, TOTAL_LIMIT_BYTES } from "./chat/files";
import { filesEnabled } from "./chat/storage";
import { drop as dropMember, removeCommunity } from "./communities/manage";
import { communityName } from "./communities/names";
import * as news from "./news";
import * as reports from "./reports";
import { blockedMessage, disconnect, isBlocked, sessionStatements, TEMP_PASSWORD_SECONDS } from "./sanctions";
import { FEATURES, LIMIT_RULES, type Feature, type Limits, save, settings, VERSION_RE } from "./settings";
import { cleanup as sharedCleanup } from "./shared/mailbox";
import { EGRESS_MONTH_BYTES, month, WORLDS_TOTAL_BYTES } from "./shared/sync";
import { ApiError, type Env, hashPassword, json, now, parseUsername, readJson } from "./util";

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L: codes get read out loud

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

export function requireAdmin(user: AuthUser): void {
  if (!user.isAdmin) throw new ApiError(403, "forbidden", "Admins only.");
}

/* ---------------- invite codes ---------------- */

async function createInvites(req: Request, env: Env, user: AuthUser): Promise<Response> {
  const body = await readJson(req);
  const count = body.count === undefined ? 1 : Number(body.count);
  const days = body.days === undefined ? 7 : Number(body.days);
  if (!Number.isInteger(count) || count < 1 || count > 20) throw new ApiError(400, "bad_count", "count must be 1-20.");
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new ApiError(400, "bad_days", "days must be 1-90.");
  const t = now();
  const codes = Array.from({ length: count }, randomCode);
  await env.DB.batch(
    codes.map((c) => env.DB.prepare("INSERT INTO invites (code, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(c, user.id, t, t + days * 86400)),
  );
  await audit(env, user.id, "invite.create", null, `count=${count} days=${days}`);
  return json({ codes, expiresAt: t + days * 86400 }, 201);
}

async function listInvites(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT i.code, i.created_at AS createdAt, i.expires_at AS expiresAt, i.used_at AS usedAt, u.username AS usedBy
       FROM invites i LEFT JOIN users u ON u.id = i.used_by ORDER BY i.created_at DESC LIMIT 100`,
  ).all();
  return json({ invites: results });
}

async function deleteInvite(env: Env, user: AuthUser, code: string): Promise<Response> {
  const r = await env.DB.prepare("DELETE FROM invites WHERE code = ? AND used_by IS NULL").bind(code.toUpperCase()).run();
  if (!r.meta.changes) throw new ApiError(404, "not_found", "No unused invite with that code.");
  await audit(env, user.id, "invite.delete");
  return json({ ok: true });
}

/* ---------------- accounts ---------------- */

interface Target {
  id: number;
  username: string;
  isAdmin: number;
  blockedUntil: number | null;
  blockedReason: string | null;
}

async function target(env: Env, username: string): Promise<Target> {
  const row = await env.DB.prepare("SELECT id, username, is_admin AS isAdmin, blocked_until AS blockedUntil, blocked_reason AS blockedReason FROM users WHERE username_lower = ?")
    .bind(parseUsername(username).toLowerCase())
    .first<Target>();
  if (!row) throw new ApiError(404, "user_not_found", "No user with that name.");
  return row;
}

async function listUsers(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    "SELECT username, email, is_admin AS isAdmin, was_admin AS wasAdmin, created_at AS createdAt, last_seen AS lastSeen, blocked_until AS blockedUntil, blocked_reason AS blockedReason FROM users ORDER BY username_lower",
  ).all<{ username: string; email: string | null; isAdmin: number; wasAdmin: number; createdAt: number; lastSeen: number; blockedUntil: number | null; blockedReason: string | null }>();
  return json({
    users: results.map(({ blockedUntil, blockedReason, ...u }) => ({
      ...u,
      isAdmin: !!u.isAdmin,
      wasAdmin: !!u.wasAdmin,
      blocked: isBlocked({ blockedUntil }) ? { until: blockedUntil || null, reason: blockedReason } : null,
    })),
  });
}

/** No email means no "forgot password" link: the admin sets a temporary one and tells the person. */
async function resetPassword(env: Env, user: AuthUser, username: string): Promise<Response> {
  const t = await target(env, username);
  const temp = randomCode().replace("-", "").toLowerCase() + "!x";
  const at = now();
  const expiresAt = at + TEMP_PASSWORD_SECONDS;
  // One admin never gets into another's account.
  const r = await env.DB.prepare("UPDATE users SET password_hash = ?, temp_password_until = ?, password_reset_at = ? WHERE id = ? AND is_admin = 0 AND was_admin = 0")
    .bind(await hashPassword(temp), expiresAt, at, t.id)
    .run();
  if (!r.meta.changes) throw new ApiError(409, "target_is_admin", "The password of an account that is or was an administrator cannot be reset.");
  await disconnect(env, t.id);
  await env.DB.batch(sessionStatements(env, t.id));
  await audit(env, user.id, "user.reset_password", { type: "user", id: t.id });
  return json({ username: t.username, temporaryPassword: temp, expiresAt });
}

/** `days` omitted or null bans for good; 1-365 suspends. The reason is shown to the sanctioned person. */
async function block(req: Request, env: Env, user: AuthUser, username: string): Promise<Response> {
  const body = await readJson(req);
  const reason = typeof body.reason === "string" ? body.reason.replace(/[\u0000-\u001f\u007f<>]/g, " ").trim() : "";
  if (!reason || reason.length > 200) throw new ApiError(400, "bad_reason", "A reason of 1-200 characters is required: the person will read it.");
  const days = body.days == null ? null : Number(body.days);
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) throw new ApiError(400, "bad_days", "days must be 1-365, or left out to ban.");
  const t = await target(env, username);
  if (t.id === user.id) throw new ApiError(400, "self", "You cannot sanction yourself.");
  const until = days === null ? 0 : now() + days * 86400;
  // Admins are never sanctioned: the role has to be taken away first.
  const r = await env.DB.prepare("UPDATE users SET blocked_until = ?, blocked_reason = ? WHERE id = ? AND is_admin = 0").bind(until, reason, t.id).run();
  if (!r.meta.changes) throw new ApiError(409, "target_is_admin", "Remove the admin role before sanctioning this account.");
  await disconnect(env, t.id);
  await audit(env, user.id, "user.block", { type: "user", id: t.id }, days === null ? "ban" : `days=${days}`);
  return json({ username: t.username, blocked: { until: until || null, reason }, message: blockedMessage({ blockedUntil: until, blockedReason: reason }) });
}

async function unblock(env: Env, user: AuthUser, username: string): Promise<Response> {
  const t = await target(env, username);
  if (!isBlocked(t)) throw new ApiError(409, "not_blocked", "That account is not sanctioned.");
  await env.DB.prepare("UPDATE users SET blocked_until = NULL, blocked_reason = NULL WHERE id = ?").bind(t.id).run();
  await audit(env, user.id, "user.unblock", { type: "user", id: t.id });
  return json({ ok: true });
}

async function revokeSessions(env: Env, user: AuthUser, username: string): Promise<Response> {
  const t = await target(env, username);
  await disconnect(env, t.id);
  await env.DB.batch(sessionStatements(env, t.id));
  await audit(env, user.id, "user.revoke_sessions", { type: "user", id: t.id });
  return json({ ok: true });
}

async function setRole(req: Request, env: Env, user: AuthUser, username: string): Promise<Response> {
  const { admin } = await readJson(req);
  if (typeof admin !== "boolean") throw new ApiError(400, "bad_request", "admin must be true or false.");
  const t = await target(env, username);
  if (t.id === user.id) throw new ApiError(400, "self", "Another admin has to change your role.");
  if (admin && isBlocked(t)) throw new ApiError(409, "target_blocked", "That account is sanctioned.");
  // The condition on the actor keeps two admins who demote each other at once from leaving none.
  const r = await env.DB.prepare("UPDATE users SET is_admin = ?, was_admin = 1 WHERE id = ? AND (SELECT is_admin FROM users WHERE id = ?) = 1").bind(admin ? 1 : 0, t.id, user.id).run();
  if (!r.meta.changes) throw new ApiError(403, "forbidden", "Admins only.");
  await audit(env, user.id, admin ? "user.grant_admin" : "user.revoke_admin", { type: "user", id: t.id });
  return json({ username: t.username, isAdmin: admin });
}

/* ---------------- settings ---------------- */

const badSetting = (message: string) => new ApiError(400, "bad_setting", message);

async function getSettings(env: Env): Promise<Response> {
  return json({ settings: await settings(env), limitRules: LIMIT_RULES });
}

async function patchSettings(req: Request, env: Env, user: AuthUser): Promise<Response> {
  const body = await readJson(req);
  const current = await settings(env);
  const changes: Record<string, unknown> = {};
  const notes: string[] = [];
  const known = ["registrationOpen", "features", "limits", "minVersion", "notice"];
  const unknown = Object.keys(body).filter((k) => !known.includes(k));
  if (unknown.length || !Object.keys(body).length) throw badSetting(`Send any of: ${known.join(", ")}.`);

  if (body.registrationOpen !== undefined) {
    if (typeof body.registrationOpen !== "boolean") throw badSetting("registrationOpen must be true or false.");
    changes.registrationOpen = body.registrationOpen;
    notes.push(`registrationOpen=${body.registrationOpen}`);
  }
  if (body.features !== undefined) {
    const entries = Object.entries((body.features ?? {}) as Record<string, unknown>);
    if (!entries.every(([k, v]) => FEATURES.includes(k as Feature) && typeof v === "boolean")) throw badSetting(`features takes true or false for: ${FEATURES.join(", ")}.`);
    changes.features = { ...current.features, ...Object.fromEntries(entries) };
    notes.push(...entries.map(([k, v]) => `${k}=${v}`));
  }
  if (body.limits !== undefined) {
    const entries = Object.entries((body.limits ?? {}) as Record<string, unknown>);
    for (const [k, v] of entries) {
      if (!Object.hasOwn(LIMIT_RULES, k)) throw badSetting(`Unknown limit: ${k.slice(0, 40)}.`);
      const rule = LIMIT_RULES[k as keyof Limits];
      if (!Number.isInteger(v) || (v as number) < rule.min || (v as number) > rule.max) throw badSetting(`${k} must be a whole number from ${rule.min} to ${rule.max}.`);
    }
    changes.limits = { ...current.limits, ...Object.fromEntries(entries) };
    notes.push(...entries.map(([k, v]) => `${k}=${v}`));
  }
  if (body.minVersion !== undefined) {
    if (body.minVersion !== null && !(typeof body.minVersion === "string" && VERSION_RE.test(body.minVersion))) throw badSetting("minVersion looks like 1.2.3, or null.");
    changes.minVersion = body.minVersion;
    notes.push(`minVersion=${body.minVersion}`);
  }
  if (body.notice !== undefined) {
    if (body.notice === null) changes.notice = null;
    else {
      const n = body.notice as { text?: unknown; level?: unknown; hours?: unknown };
      const text = typeof n.text === "string" ? n.text.replace(/[\u0000-\u001f\u007f]/g, " ").trim() : "";
      const level = n.level === undefined ? "info" : n.level;
      const hours = n.hours == null ? null : Number(n.hours);
      if (!text || text.length > 200 || /<[a-z!/?]/i.test(text)) throw badSetting("The notice is plain text of 1-200 characters.");
      if (level !== "info" && level !== "warning") throw badSetting("level is info or warning.");
      if (hours !== null && (!Number.isInteger(hours) || hours < 1 || hours > 720)) throw badSetting("hours must be 1-720, or left out.");
      changes.notice = { id: Date.now(), text, level, expiresAt: hours === null ? null : now() + hours * 3600 };
    }
    notes.push(body.notice === null ? "notice=cleared" : "notice=published");
  }
  await save(env, changes);
  await audit(env, user.id, "settings.update", null, notes.join(" ").slice(0, 300));
  return getSettings(env);
}

/* ---------------- usage ---------------- */

/** Totals only. What the Worker cannot measure is listed instead of guessed. */
async function usage(env: Env): Promise<Response> {
  const t = now();
  const r = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM users) AS total,
            (SELECT COUNT(*) FROM users WHERE last_seen >= ?1 - 86400) AS day,
            (SELECT COUNT(*) FROM users WHERE last_seen >= ?1 - 604800) AS week,
            (SELECT COUNT(*) FROM users WHERE last_seen >= ?1 - 2592000) AS month,
            (SELECT COUNT(*) FROM users WHERE created_at >= ?1 - 604800) AS newWeek,
            (SELECT COUNT(*) FROM users WHERE blocked_until = 0 OR blocked_until > ?1) AS blocked,
            (SELECT COUNT(*) FROM communities) AS communities,
            (SELECT COUNT(*) FROM shared_servers) AS sharedServers,
            (SELECT COUNT(*) FROM voice_members WHERE seen_at >= ?1 - 40) AS inVoice,
            (SELECT COUNT(*) FROM call_members WHERE state = 'joined' AND seen_at >= ?1 - 40) AS inCalls,
            (SELECT COALESCE(SUM(size), 0) FROM attachments) AS chatBytes,
            (SELECT COALESCE(SUM(size), 0) FROM shared_chunks) AS worldBytes,
            (SELECT COALESCE(SUM(bytes), 0) FROM shared_egress WHERE month = ?2) AS egressBytes,
            (SELECT CASE WHEN ?1 - window_start < 86400 THEN count ELSE 0 END FROM rate_limits WHERE key = 'cf:all') AS catalog`,
  )
    .bind(t, month())
    .all<Record<string, number | null>>();
  const n = r.results[0]!;
  return json({
    users: { total: n.total, activeDay: n.day, activeWeek: n.week, activeMonth: n.month, newWeek: n.newWeek, blocked: n.blocked },
    now: { inVoice: n.inVoice, inCalls: n.inCalls },
    content: { communities: n.communities, sharedServers: n.sharedServers },
    quotas: {
      databaseBytes: { used: r.meta.size_after ?? null, limit: 500 * 1024 * 1024 },
      chatFileBytes: { used: n.chatBytes, limit: TOTAL_LIMIT_BYTES, perAccount: USER_QUOTA_BYTES },
      worldFileBytes: { used: n.worldBytes, limit: WORLDS_TOTAL_BYTES },
      worldDownloadBytesMonth: { used: n.egressBytes, limit: EGRESS_MONTH_BYTES },
      catalogRequestsDay: { used: n.catalog ?? 0, limit: 40000 },
    },
    notMeasured: [
      "Workers requests per day (Cloudflare dashboard)",
      "D1 rows read and written per day (Cloudflare dashboard)",
      "Download traffic of chat files and skins (Supabase dashboard)",
      "Voice relay minutes (LiveKit dashboard)",
      "Players without an account and offline play",
    ],
  });
}

/* ---------------- communities ---------------- */

async function listCommunities(env: Env, after: number): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT c.id AS id, c.name AS name, u.username AS owner, c.created_at AS createdAt,
            (SELECT COUNT(*) FROM community_members m WHERE m.community_id = c.id AND m.state = 'member') AS members
       FROM communities c JOIN users u ON u.id = c.owner_id WHERE c.id > ? ORDER BY c.id LIMIT 50`,
  )
    .bind(after)
    .all();
  return json({ communities: results });
}

async function communityNamed(env: Env, id: number): Promise<{ id: number; name: string; ownerId: number }> {
  const row = await env.DB.prepare("SELECT id, name, owner_id AS ownerId FROM communities WHERE id = ?").bind(id).first<{ id: number; name: string; ownerId: number }>();
  if (!row) throw new ApiError(404, "not_found", "That community does not exist.");
  return row;
}

async function communityDetail(env: Env, id: number): Promise<Response> {
  const c = await communityNamed(env, id);
  const { results } = await env.DB.prepare("SELECT u.username AS username, u.id AS userId, m.state AS state FROM community_members m JOIN users u ON u.id = m.user_id WHERE m.community_id = ? ORDER BY u.username_lower")
    .bind(id)
    .all<{ username: string; userId: number; state: string }>();
  return json({ id, name: c.name, members: results.map((m) => ({ username: m.username, owner: m.userId === c.ownerId, invited: m.state === "invited" })) });
}

async function renameCommunity(req: Request, env: Env, user: AuthUser, id: number): Promise<Response> {
  const name = communityName((await readJson(req)).name);
  await communityNamed(env, id);
  await env.DB.prepare("UPDATE communities SET name = ? WHERE id = ?").bind(name, id).run();
  await audit(env, user.id, "community.rename", { type: "community", id });
  return json({ ok: true });
}

async function deleteCommunity(env: Env, user: AuthUser, id: number): Promise<Response> {
  await communityNamed(env, id);
  await removeCommunity(env, id);
  await audit(env, user.id, "community.delete", { type: "community", id });
  return json({ ok: true });
}

async function removeFromCommunity(env: Env, user: AuthUser, id: number, username: string): Promise<Response> {
  const c = await communityNamed(env, id);
  const t = await target(env, username);
  if (t.id === c.ownerId) throw new ApiError(409, "is_owner", "The owner cannot be removed. Delete the community instead.");
  if (!(await env.DB.prepare("SELECT 1 AS ok FROM community_members WHERE community_id = ? AND user_id = ?").bind(id, t.id).first())) {
    throw new ApiError(404, "not_member", "That player is not in the community.");
  }
  await dropMember(env, id, t.id);
  await audit(env, user.id, "community.remove_member", { type: "community", id }, `userId=${t.id}`);
  return json({ ok: true });
}

/* ---------------- storage ---------------- */

const stored = async (env: Env) =>
  (await env.DB.prepare("SELECT (SELECT COALESCE(SUM(size), 0) FROM attachments) AS chat, (SELECT COALESCE(SUM(size), 0) FROM shared_chunks) AS worlds").first<{ chat: number; worlds: number }>())!;

/** The daily cleanup on demand: files of deleted accounts, channels and servers, and whatever expired. */
async function cleanStorage(env: Env, user: AuthUser): Promise<Response> {
  if (!filesEnabled(env)) throw new ApiError(503, "files_unavailable", "File storage is not set up.");
  const before = await stored(env);
  await chatCleanup(env);
  await sharedCleanup(env);
  const after = await stored(env);
  const freed = { chatBytes: before.chat - after.chat, worldBytes: before.worlds - after.worlds };
  await audit(env, user.id, "storage.cleanup", null, `chat=${freed.chatBytes} worlds=${freed.worldBytes}`);
  return json({ freed });
}

/* ---------------- routes ---------------- */

/** `/v1/admin/…`. Website sessions only: a game token never gets here. */
export async function handle(req: Request, env: Env, user: AuthUser, url: URL): Promise<Response> {
  requireAdmin(user);
  const path = url.pathname.slice("/v1/admin".length);
  const m = req.method;
  let r: RegExpExecArray | null;

  if (path === "/invites") {
    if (m === "POST") return createInvites(req, env, user);
    if (m === "GET") return listInvites(env);
  }
  if ((r = /^\/invites\/([A-Za-z0-9-]{5,20})$/.exec(path)) && m === "DELETE") return deleteInvite(env, user, r[1]!);
  if (path === "/users" && m === "GET") return listUsers(env);
  if ((r = /^\/users\/([A-Za-z0-9_]{3,16})\/(reset-password|block|sessions\/revoke|role)$/.exec(path))) {
    const [, name, what] = r as unknown as [string, string, string];
    if (what === "reset-password" && m === "POST") return resetPassword(env, user, name);
    if (what === "block" && m === "POST") return block(req, env, user, name);
    if (what === "block" && m === "DELETE") return unblock(env, user, name);
    if (what === "sessions/revoke" && m === "POST") return revokeSessions(env, user, name);
    if (what === "role" && m === "PUT") return setRole(req, env, user, name);
  }
  if (path === "/settings") {
    if (m === "GET") return getSettings(env);
    if (m === "PATCH") return patchSettings(req, env, user);
  }
  if (path === "/usage" && m === "GET") return usage(env);
  if (path === "/communities" && m === "GET") return listCommunities(env, Math.max(0, Number(url.searchParams.get("after")) || 0));
  if ((r = /^\/communities\/(\d{1,15})$/.exec(path))) {
    const id = Number(r[1]);
    if (m === "GET") return communityDetail(env, id);
    if (m === "PATCH") return renameCommunity(req, env, user, id);
    if (m === "DELETE") return deleteCommunity(env, user, id);
  }
  if ((r = /^\/communities\/(\d{1,15})\/members\/([A-Za-z0-9_]{3,16})$/.exec(path)) && m === "DELETE") return removeFromCommunity(env, user, Number(r[1]), r[2]!);
  if (path === "/storage/cleanup" && m === "POST") return cleanStorage(env, user);
  if (path === "/audit" && m === "GET") return json({ entries: await auditEntries(env, Math.max(0, Number(url.searchParams.get("before")) || 0)) });
  if (path === "/reports" && m === "GET") return reports.adminList(env, url.searchParams);
  if ((r = /^\/reports\/(\d{1,15})$/.exec(path))) {
    const id = Number(r[1]);
    if (m === "GET") return reports.adminGet(env, id);
    if (m === "PATCH") {
      const { response, note } = await reports.adminPatch(req, env, id);
      await audit(env, user.id, "report.update", { type: "report", id }, note);
      return response;
    }
    if (m === "DELETE") {
      await reports.adminDelete(env, id);
      await audit(env, user.id, "report.delete", { type: "report", id });
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }
  }
  if (path === "/news" && m === "POST") return news.create(req, env, user);
  if ((r = /^\/news\/(\d{1,15})$/.exec(path))) {
    if (m === "PATCH") return news.update(req, env, user, Number(r[1]));
    if (m === "DELETE") return news.remove(env, user, Number(r[1]));
  }
  throw new ApiError(404, "not_found", "Not found.");
}
