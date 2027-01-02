import { purgeUser } from "./chat/files";
import { BLOCK_COLUMNS, disconnect, keepBannedIdentity, requireIdentityFree, PASSWORD_COLUMNS, requireNotBlocked, requireUnexpired, sessionStatements } from "./sanctions";
import { settings } from "./settings";
import { ApiError, type Env, hashPassword, json, newToken, now, parseEmail, parsePassword, parseUsername, rateLimit, rateLimitCheck, rateLimitHit, readJson, secretEquals, sha256Hex, verifyPassword } from "./util";

const SESSION_TTL = 30 * 24 * 3600;

export interface AuthUser {
  id: number;
  username: string;
  email: string | null;
  isAdmin: boolean;
  /** When an admin last reset the password. Never cleared: the owner has to be able to see it. */
  passwordResetAt?: number;
  /** Signed in with a temporary password: nothing but changing it. */
  mustChangePassword?: true;
}

/** Whoever holds a temporary password (the admin knows it) learns the name and nothing else. */
function view(u: { id: number; username: string; email: string | null; isAdmin: number; tempUntil: number | null; passwordResetAt: number | null }): AuthUser {
  const temporary = u.tempUntil != null;
  return {
    id: u.id,
    username: u.username,
    email: temporary ? null : u.email,
    isAdmin: !temporary && !!u.isAdmin,
    ...(u.passwordResetAt ? { passwordResetAt: u.passwordResetAt } : {}),
    ...(temporary ? { mustChangePassword: true as const } : {}),
  };
}

async function startSession(env: Env, userId: number): Promise<{ token: string; expiresAt: number }> {
  const token = newToken();
  const t = now();
  const expiresAt = t + SESSION_TTL;
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, t, expiresAt)
    .run();
  return { token, expiresAt };
}

const DUMMY_HASH = "pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const clientIp = (req: Request) => req.headers.get("cf-connecting-ip") ?? "local";

export async function register(req: Request, env: Env): Promise<Response> {
  await rateLimit(env, `register:${clientIp(req)}`, 5, 3600);
  const body = await readJson(req);
  const username = parseUsername(body.username);
  const password = parsePassword(body.password);
  const email = parseEmail(body.email);
  const invite = typeof body.invite === "string" ? body.invite.trim().toUpperCase() : "";
  // A yes or no only: no birth date is asked for or stored. Accounts are created on the website, never by the launcher.
  if (body.over13 !== true) throw new ApiError(400, "age_required", "You have to confirm that you are over 13.");
  // Whole-site ceiling against a spread-out flood; plenty for a group of friends. Only well-formed requests are
  // checked here and only accounts that were really created are counted (below), so junk cannot use it up.
  await rateLimitCheck(env, "register:all", 60, 86400);
  const lower = username.toLowerCase();
  await requireIdentityFree(env, lower, email);
  const open = (await settings(env)).registrationOpen;

  // Before anyone exists, the SETUP_CODE secret stands in for an invite and the account becomes admin.
  const first = ((await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>())?.n ?? 0) === 0;
  if (first) {
    if (!env.SETUP_CODE || !(await secretEquals(body.invite, env.SETUP_CODE))) throw new ApiError(403, "setup_code", "The setup code is wrong or not configured.");
  } else if (!open) {
    const inv = await env.DB.prepare("SELECT code FROM invites WHERE code = ? AND used_by IS NULL AND expires_at > ?").bind(invite, now()).first();
    if (!inv) throw new ApiError(403, "bad_invite", "That invite code is invalid, used or expired.");
  }

  if (await env.DB.prepare("SELECT 1 FROM users WHERE username_lower = ?").bind(lower).first()) {
    throw new ApiError(409, "username_taken", "That username is already taken.");
  }
  const hash = await hashPassword(password);
  let id: number;
  try {
    const r = await env.DB.prepare("INSERT INTO users (username, username_lower, password_hash, created_at, email, is_admin, was_admin, uuid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(username, lower, hash, now(), email, first ? 1 : 0, first ? 1 : 0, crypto.randomUUID().replaceAll("-", ""))
      .run();
    id = Number(r.meta.last_row_id);
  } catch {
    throw new ApiError(409, "username_taken", "That username is already taken.");
  }
  if (!first && !open) {
    // Single-use: if two people race for one code, the loser's account is rolled back.
    const claim = await env.DB.prepare("UPDATE invites SET used_by = ?, used_at = ? WHERE code = ? AND used_by IS NULL").bind(id, now(), invite).run();
    if (!claim.meta.changes) {
      await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
      throw new ApiError(403, "bad_invite", "That invite code is invalid, used or expired.");
    }
  }
  await rateLimitHit(env, "register:all", 86400);
  const s = await startSession(env, id);
  return json({ user: { id, username, email, isAdmin: first }, ...s }, 201);
}

export async function login(req: Request, env: Env): Promise<Response> {
  const ip = clientIp(req);
  await rateLimit(env, `login:${ip}`, 10, 60);
  const body = await readJson(req);
  const username = typeof body.username === "string" ? body.username : "";
  const password = typeof body.password === "string" ? body.password : "";
  const row = await env.DB.prepare(`SELECT u.id, u.username, u.password_hash, u.email, u.is_admin AS isAdmin, ${BLOCK_COLUMNS}, ${PASSWORD_COLUMNS} FROM users u WHERE u.username_lower = ?`)
    .bind(username.toLowerCase())
    .first<SignedIn & { password_hash: string }>();
  // Always run a hash so a missing user costs the same as a wrong password.
  const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
  if (!row || !ok) throw new ApiError(401, "bad_credentials", "Wrong username or password.");
  // Only after the password: a stranger learns nothing about someone else's account.
  requireNotBlocked(row);
  requireUnexpired(row);
  const s = await startSession(env, row.id);
  return json({ user: view(row), ...s });
}

type SignedIn = { id: number; username: string; email: string | null; isAdmin: number; blockedUntil: number | null; blockedReason: string | null; tempUntil: number | null; passwordResetAt: number | null };

/** Every signed-in request passes here, so a sanction applies to all of them. */
function toUser(row: SignedIn, allowTemporary: boolean): AuthUser {
  requireNotBlocked(row);
  requireUnexpired(row);
  if (row.tempUntil != null && !allowTemporary) throw new ApiError(403, "password_change_required", "Change your temporary password on the website first.");
  return view(row);
}

/** `allowTemporary` is only for reading who you are and changing the password. */
export async function authenticate(req: Request, env: Env, allowLauncherToken = false, allowTemporary = false): Promise<AuthUser> {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer (.+)$/.exec(h);
  if (!m) throw new ApiError(401, "unauthorized", "Missing session token.");
  if (allowLauncherToken) {
    // The launcher signs in through the game's login (Yggdrasil), so it only holds that token. It is
    // accepted for the friends features only; everything else still needs a website session.
    const hash = await sha256Hex(m[1]!);
    const viaGame = await env.DB.prepare(
      `SELECT u.id AS id, u.username AS username, u.email AS email, u.is_admin AS isAdmin, ${BLOCK_COLUMNS}, ${PASSWORD_COLUMNS} FROM ygg_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND t.expires_at > ?`,
    ).bind(hash, now()).first<SignedIn>();
    if (viaGame) return toUser(viaGame, false);
  }
  const row = await env.DB.prepare(
    `SELECT u.id AS id, u.username AS username, u.email AS email, u.is_admin AS isAdmin, ${BLOCK_COLUMNS}, ${PASSWORD_COLUMNS} FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(await sha256Hex(m[1]!), now())
    .first<SignedIn>();
  if (!row) throw new ApiError(401, "unauthorized", "Session expired. Sign in again.");
  return toUser(row, allowTemporary);
}

export async function logout(req: Request, env: Env): Promise<Response> {
  const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "");
  if (m) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(m[1]!)).run();
  return json({ ok: true });
}

export async function changePassword(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `pw:${user.id}`, 5, 600);
  const body = await readJson(req);
  const next = parsePassword(body.newPassword);
  const row = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?").bind(user.id).first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(typeof body.password === "string" ? body.password : "", row.password_hash))) {
    throw new ApiError(401, "bad_credentials", "Current password is wrong.");
  }
  if (user.mustChangePassword && next === body.password) throw new ApiError(400, "bad_password", "Choose a password other than the temporary one.");
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ?, temp_password_until = NULL WHERE id = ?").bind(await hashPassword(next), user.id),
    // Every other device must sign in again, launchers included.
    ...sessionStatements(env, user.id),
  ]);
  const s = await startSession(env, user.id);
  return json({ ok: true, ...s });
}

export async function deleteAccount(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `pw:${user.id}`, 5, 600);
  const body = await readJson(req);
  const row = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?").bind(user.id).first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(typeof body.password === "string" ? body.password : "", row.password_hash))) {
    throw new ApiError(401, "bad_credentials", "Password is wrong.");
  }
  await erase(env, user.id);
  return json({ ok: true });
}

/** A sanctioned account cannot sign in, but its owner can still delete it. */
export async function deleteWithCredentials(req: Request, env: Env): Promise<Response> {
  await rateLimit(env, `erase:${clientIp(req)}`, 5, 600);
  const body = await readJson(req);
  const username = typeof body.username === "string" ? body.username.toLowerCase() : "";
  const row = await env.DB.prepare("SELECT id, password_hash, temp_password_until AS tempUntil FROM users WHERE username_lower = ?").bind(username).first<{ id: number; password_hash: string; tempUntil: number | null }>();
  const ok = await verifyPassword(typeof body.password === "string" ? body.password : "", row?.password_hash ?? DUMMY_HASH);
  if (!row || !ok) throw new ApiError(401, "bad_credentials", "Wrong username or password.");
  // A password the admin knows cannot erase the account either.
  if (row.tempUntil != null) throw new ApiError(403, "password_change_required", "Change your temporary password on the website first.");
  await erase(env, row.id);
  return json({ ok: true });
}

async function erase(env: Env, userId: number): Promise<void> {
  const alone = await env.DB.prepare(
    "SELECT 1 AS ok FROM users WHERE id = ?1 AND is_admin = 1 AND NOT EXISTS (SELECT 1 FROM users WHERE is_admin = 1 AND id <> ?1) AND EXISTS (SELECT 1 FROM users WHERE id <> ?1)",
  ).bind(userId).first();
  if (alone) throw new ApiError(409, "last_admin", "Give someone else the admin role before deleting this account.");
  await keepBannedIdentity(env, userId);
  await disconnect(env, userId);
  await purgeUser(env, userId);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM skins WHERE user_id = ?").bind(userId),
    ...sessionStatements(env, userId),
    env.DB.prepare("DELETE FROM friendships WHERE requester_id = ? OR addressee_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM messages WHERE from_id = ? OR to_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM game_invites WHERE from_id = ? OR to_id = ?").bind(userId, userId),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
  ]);
}

export async function updateEmail(req: Request, env: Env, user: AuthUser): Promise<Response> {
  const email = parseEmail((await readJson(req)).email);
  await requireIdentityFree(env, null, email);
  await env.DB.prepare("UPDATE users SET email = ? WHERE id = ?").bind(email, user.id).run();
  return json({ ok: true, email });
}
