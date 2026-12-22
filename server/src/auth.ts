import { ApiError, type Env, hashPassword, json, newToken, now, parsePassword, parseUsername, rateLimit, readJson, sha256Hex, verifyPassword } from "./util";

const SESSION_TTL = 30 * 24 * 3600;

export interface AuthUser {
  id: number;
  username: string;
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

const clientIp = (req: Request) => req.headers.get("cf-connecting-ip") ?? "local";

export async function register(req: Request, env: Env): Promise<Response> {
  await rateLimit(env, `register:${clientIp(req)}`, 5, 3600);
  const body = await readJson(req);
  const username = parseUsername(body.username);
  const password = parsePassword(body.password);
  const lower = username.toLowerCase();
  const exists = await env.DB.prepare("SELECT 1 FROM users WHERE username_lower = ?").bind(lower).first();
  if (exists) throw new ApiError(409, "username_taken", "That username is already taken.");
  const hash = await hashPassword(password);
  let id: number;
  try {
    const r = await env.DB.prepare("INSERT INTO users (username, username_lower, password_hash, created_at) VALUES (?, ?, ?, ?)")
      .bind(username, lower, hash, now())
      .run();
    id = Number(r.meta.last_row_id);
  } catch {
    // Lost a race with another registration of the same name.
    throw new ApiError(409, "username_taken", "That username is already taken.");
  }
  const s = await startSession(env, id);
  return json({ user: { id, username }, ...s }, 201);
}

export async function login(req: Request, env: Env): Promise<Response> {
  const ip = clientIp(req);
  await rateLimit(env, `login:${ip}`, 10, 60);
  const body = await readJson(req);
  const username = typeof body.username === "string" ? body.username : "";
  const password = typeof body.password === "string" ? body.password : "";
  const row = await env.DB.prepare("SELECT id, username, password_hash FROM users WHERE username_lower = ?")
    .bind(username.toLowerCase())
    .first<{ id: number; username: string; password_hash: string }>();
  // Always run a hash so a missing user costs the same as a wrong password.
  const ok = await verifyPassword(password, row?.password_hash ?? "pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
  if (!row || !ok) throw new ApiError(401, "bad_credentials", "Wrong username or password.");
  const s = await startSession(env, row.id);
  return json({ user: { id: row.id, username: row.username }, ...s });
}

export async function authenticate(req: Request, env: Env): Promise<AuthUser> {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer (.+)$/.exec(h);
  if (!m) throw new ApiError(401, "unauthorized", "Missing session token.");
  const row = await env.DB.prepare(
    "SELECT u.id AS id, u.username AS username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
  )
    .bind(await sha256Hex(m[1]!), now())
    .first<AuthUser>();
  if (!row) throw new ApiError(401, "unauthorized", "Session expired. Sign in again.");
  return row;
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
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(next), user.id),
    // Every other device must sign in again.
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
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
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
    env.DB.prepare("DELETE FROM friendships WHERE requester_id = ? OR addressee_id = ?").bind(user.id, user.id),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id),
  ]);
  return json({ ok: true });
}
