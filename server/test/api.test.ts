import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let ipCounter = 0;
const freshIp = () => `10.0.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;

async function api(method: string, path: string, opts: { token?: string; body?: unknown; ip?: string } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": opts.ip ?? freshIp() };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await SELF.fetch(`https://api.test${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  return { status: res.status, body: (await res.json()) as any };
}

let inviteCounter = 0;
export async function mkInvite(): Promise<string> {
  const code = `TEST${String(inviteCounter++).padStart(6, "0")}`;
  await env.DB.prepare("INSERT INTO invites (code, created_by, created_at, expires_at) VALUES (?, 0, 1, 9999999999)").bind(code).run();
  return code;
}

async function signup(username: string, password = "correct-horse") {
  const r = await api("POST", "/v1/register", { body: { username, password, invite: await mkInvite(), over13: true } });
  expect(r.status).toBe(201);
  return r.body.token as string;
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM friendships"),
    env.DB.prepare("DELETE FROM skins"),
    env.DB.prepare("DELETE FROM invites"),
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM users"),
    env.DB.prepare("DELETE FROM rate_limits"),
    // Registration is invite-only once anyone exists; the first-account bootstrap has its own tests.
    env.DB.prepare("INSERT INTO users (username, username_lower, password_hash, created_at, is_admin) VALUES ('seedadmin', 'seedadmin', 'x', 1, 1)"),
  ]);
});

afterEach(() => vi.useRealTimers());

describe("accounts", () => {
  it("registers, returns a token and never exposes the hash", async () => {
    const r = await api("POST", "/v1/register", { body: { username: "Steve_01", password: "correct-horse", invite: await mkInvite(), over13: true } });
    expect(r.status).toBe(201);
    expect(r.body.user.username).toBe("Steve_01");
    expect(JSON.stringify(r.body)).not.toContain("pbkdf2");
    const me = await api("GET", "/v1/me", { token: r.body.token });
    expect(me.body.user.username).toBe("Steve_01");
  });

  it("stores only a hash of the session token", async () => {
    const token = await signup("alice");
    const rows = await env.DB.prepare("SELECT token_hash FROM sessions").all<{ token_hash: string }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]!.token_hash).not.toBe(token);
    expect(rows.results[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects bad usernames and short passwords", async () => {
    for (const username of ["ab", "has space", "waytoolongusername1", "emoji😀", "a-b"]) {
      expect((await api("POST", "/v1/register", { body: { username, password: "correct-horse", invite: await mkInvite(), over13: true } })).body.error.code).toBe("bad_username");
    }
    expect((await api("POST", "/v1/register", { body: { username: "okname", password: "short", invite: await mkInvite(), over13: true } })).body.error.code).toBe("bad_password");
  });

  it("treats usernames as case-insensitive and unique", async () => {
    await signup("Alice");
    const r = await api("POST", "/v1/register", { body: { username: "aLiCe", password: "correct-horse", invite: await mkInvite(), over13: true } });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("username_taken");
  });

  it("logs in case-insensitively and refuses a wrong password with the same error as an unknown user", async () => {
    await signup("Alice");
    expect((await api("POST", "/v1/login", { body: { username: "alice", password: "correct-horse", over13: true } })).status).toBe(200);
    const wrong = await api("POST", "/v1/login", { body: { username: "alice", password: "nope-nope-nope", over13: true } });
    const ghost = await api("POST", "/v1/login", { body: { username: "nobody", password: "nope-nope-nope", over13: true } });
    expect(wrong.status).toBe(401);
    expect(ghost.status).toBe(401);
    expect(wrong.body).toEqual(ghost.body);
  });

  it("rate limits login attempts per IP", async () => {
    await signup("alice");
    const ip = "203.0.113.9";
    // Limits count per 60 s window: a slow PC must not open a new one halfway through the loop.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    for (let i = 0; i < 10; i++) await api("POST", "/v1/login", { ip, body: { username: "alice", password: "wrong-wrong", over13: true } });
    expect((await api("POST", "/v1/login", { ip, body: { username: "alice", password: "correct-horse", over13: true } })).status).toBe(429);
  });

  it("rate limits registrations per IP", async () => {
    const ip = "203.0.113.50";
    // Limits count per 60 s window: a slow PC must not open a new one halfway through the loop.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    for (let i = 0; i < 5; i++) expect((await api("POST", "/v1/register", { ip, body: { username: `user${i}abc`, password: "correct-horse", invite: await mkInvite(), over13: true } })).status).toBe(201);
    expect((await api("POST", "/v1/register", { ip, body: { username: "user_six", password: "correct-horse", invite: await mkInvite(), over13: true } })).status).toBe(429);
  });

  it("requires a valid, unexpired token", async () => {
    expect((await api("GET", "/v1/me")).status).toBe(401);
    expect((await api("GET", "/v1/me", { token: "garbage" })).status).toBe(401);
    const token = await signup("alice");
    await env.DB.prepare("UPDATE sessions SET expires_at = 1").run();
    expect((await api("GET", "/v1/me", { token })).status).toBe(401);
  });

  it("logout kills the session", async () => {
    const token = await signup("alice");
    await api("POST", "/v1/logout", { token });
    expect((await api("GET", "/v1/me", { token })).status).toBe(401);
  });

  it("changing the password signs out other devices and keeps the new one", async () => {
    const old = await signup("alice");
    const r = await api("POST", "/v1/me/password", { token: old, body: { password: "correct-horse", newPassword: "battery-staple" } });
    expect(r.status).toBe(200);
    expect((await api("GET", "/v1/me", { token: old })).status).toBe(401);
    expect((await api("GET", "/v1/me", { token: r.body.token })).status).toBe(200);
    expect((await api("POST", "/v1/login", { body: { username: "alice", password: "battery-staple", over13: true } })).status).toBe(200);
    expect((await api("POST", "/v1/login", { body: { username: "alice", password: "correct-horse", over13: true } })).status).toBe(401);
  });

  it("refuses a password change with the wrong current password", async () => {
    const token = await signup("alice");
    expect((await api("POST", "/v1/me/password", { token, body: { password: "wrong-wrong", newPassword: "battery-staple" } })).status).toBe(401);
  });

  it("deletes an account together with its sessions and friendships", async () => {
    const a = await signup("alice");
    const b = await signup("bobby");
    await api("POST", "/v1/friends/requests", { token: a, body: { username: "bobby", over13: true } });
    expect((await api("DELETE", "/v1/me", { token: a, body: { password: "wrong-wrong" } })).status).toBe(401);
    expect((await api("DELETE", "/v1/me", { token: a, body: { password: "correct-horse" } })).status).toBe(200);
    expect((await api("GET", "/v1/me", { token: a })).status).toBe(401);
    expect((await api("GET", "/v1/friends", { token: b })).body.incoming).toEqual([]);
    expect((await api("POST", "/v1/register", { body: { username: "alice", password: "correct-horse", invite: await mkInvite(), over13: true } })).status).toBe(201);
  });

  it("rejects malformed JSON and unknown routes", async () => {
    const res = await SELF.fetch("https://api.test/v1/register", { method: "POST", body: "{nope", headers: { "cf-connecting-ip": freshIp() } });
    expect(res.status).toBe(400);
    expect((await api("GET", "/nothing")).status).toBe(404);
    expect((await api("GET", "/v1/health")).status).toBe(200);
  });
});

describe("friends", () => {
  it("runs the full request -> accept flow", async () => {
    const a = await signup("alice");
    const b = await signup("bobby");
    const req = await api("POST", "/v1/friends/requests", { token: a, body: { username: "BOBBY", over13: true } });
    expect(req.status).toBe(201);
    expect(req.body.status).toBe("pending");

    const bobList = await api("GET", "/v1/friends", { token: b });
    expect(bobList.body.incoming.map((x: any) => x.username)).toEqual(["alice"]);
    const aliceList = await api("GET", "/v1/friends", { token: a });
    expect(aliceList.body.outgoing.map((x: any) => x.username)).toEqual(["bobby"]);
    expect(aliceList.body.friends).toEqual([]);

    const id = bobList.body.incoming[0].id;
    expect((await api("POST", `/v1/friends/requests/${id}/accept`, { token: b })).status).toBe(200);
    for (const t of [a, b]) {
      const l = await api("GET", "/v1/friends", { token: t });
      expect(l.body.friends).toHaveLength(1);
      expect(l.body.incoming).toEqual([]);
      expect(l.body.outgoing).toEqual([]);
    }
  });

  it("lets only the addressee answer, and only once", async () => {
    const a = await signup("alice");
    const b = await signup("bobby");
    const c = await signup("carol");
    await api("POST", "/v1/friends/requests", { token: a, body: { username: "bobby", over13: true } });
    const id = (await api("GET", "/v1/friends", { token: b })).body.incoming[0].id;
    expect((await api("POST", `/v1/friends/requests/${id}/accept`, { token: a })).status).toBe(404);
    expect((await api("POST", `/v1/friends/requests/${id}/accept`, { token: c })).status).toBe(404);
    expect((await api("POST", `/v1/friends/requests/${id}/decline`, { token: b })).status).toBe(200);
    expect((await api("POST", `/v1/friends/requests/${id}/accept`, { token: b })).status).toBe(404);
    expect((await api("GET", "/v1/friends", { token: a })).body.outgoing).toEqual([]);
  });

  it("accepts automatically when both sides ask each other", async () => {
    const a = await signup("alice");
    const b = await signup("bobby");
    await api("POST", "/v1/friends/requests", { token: a, body: { username: "bobby", over13: true } });
    const back = await api("POST", "/v1/friends/requests", { token: b, body: { username: "alice", over13: true } });
    expect(back.body.status).toBe("accepted");
    expect((await api("GET", "/v1/friends", { token: a })).body.friends).toHaveLength(1);
  });

  it("refuses duplicates, self-requests and unknown users", async () => {
    const a = await signup("alice");
    const b = await signup("bobby");
    expect((await api("POST", "/v1/friends/requests", { token: a, body: { username: "alice", over13: true } })).body.error.code).toBe("self");
    expect((await api("POST", "/v1/friends/requests", { token: a, body: { username: "ghost", over13: true } })).status).toBe(404);
    await api("POST", "/v1/friends/requests", { token: a, body: { username: "bobby", over13: true } });
    expect((await api("POST", "/v1/friends/requests", { token: a, body: { username: "bobby", over13: true } })).body.error.code).toBe("already_requested");
    const id = (await api("GET", "/v1/friends", { token: b })).body.incoming[0].id;
    await api("POST", `/v1/friends/requests/${id}/accept`, { token: b });
    expect((await api("POST", "/v1/friends/requests", { token: a, body: { username: "bobby", over13: true } })).body.error.code).toBe("already_friends");
  });

  it("removes a friend for both sides and cancels a pending request", async () => {
    const a = await signup("alice");
    const b = await signup("bobby");
    const c = await signup("carol");
    await api("POST", "/v1/friends/requests", { token: a, body: { username: "bobby", over13: true } });
    const id = (await api("GET", "/v1/friends", { token: b })).body.incoming[0].id;
    await api("POST", `/v1/friends/requests/${id}/accept`, { token: b });
    expect((await api("DELETE", "/v1/friends/alice", { token: b })).status).toBe(200);
    expect((await api("GET", "/v1/friends", { token: a })).body.friends).toEqual([]);
    expect((await api("DELETE", "/v1/friends/alice", { token: b })).status).toBe(404);

    await api("POST", "/v1/friends/requests", { token: a, body: { username: "carol", over13: true } });
    expect((await api("DELETE", "/v1/friends/carol", { token: a })).status).toBe(200);
    expect((await api("GET", "/v1/friends", { token: c })).body.incoming).toEqual([]);
  });

  async function befriend(a: string, b: string, bName: string) {
    await api("POST", "/v1/friends/requests", { token: a, body: { username: bName, over13: true } });
    const id = (await api("GET", "/v1/friends", { token: b })).body.incoming[0].id;
    await api("POST", `/v1/friends/requests/${id}/accept`, { token: b });
  }

  it("shows presence only to friends, hides invisible users, and expires stale pings", async () => {
    const a = await signup("alice");
    const b = await signup("bobby");
    const c = await signup("carol");
    await befriend(a, b, "bobby");

    await api("PUT", "/v1/presence", { token: b, body: { status: "online", activity: "Playing ATM10" } });
    let f = (await api("GET", "/v1/friends", { token: a })).body.friends[0];
    expect(f).toMatchObject({ username: "bobby", online: true, status: "online", activity: "Playing ATM10" });
    // carol is not a friend: she sees nothing about bobby.
    expect(JSON.stringify((await api("GET", "/v1/friends", { token: c })).body)).not.toContain("bobby");

    await api("PUT", "/v1/presence", { token: b, body: { status: "invisible", activity: "secret" } });
    f = (await api("GET", "/v1/friends", { token: a })).body.friends[0];
    expect(f).toMatchObject({ online: false, status: "offline", activity: null });

    await api("PUT", "/v1/presence", { token: b, body: { status: "away" } });
    await env.DB.prepare("UPDATE users SET last_seen = last_seen - 260 WHERE username = 'bobby'").run();
    f = (await api("GET", "/v1/friends", { token: a })).body.friends[0];
    expect(f).toMatchObject({ online: false, status: "offline", activity: null });
    expect(f.lastSeen).toBeGreaterThan(0);
  });

  it("validates presence input and strips control characters", async () => {
    const a = await signup("alice");
    expect((await api("PUT", "/v1/presence", { token: a, body: { status: "dnd" } })).status).toBe(400);
    expect((await api("PUT", "/v1/presence", { token: a, body: { activity: "x".repeat(41) } })).status).toBe(400);
    expect((await api("PUT", "/v1/presence", { token: a, body: { activity: "hi\u0007there" } })).status).toBe(200);
    const row = await env.DB.prepare("SELECT activity FROM users WHERE username = 'alice'").first<{ activity: string }>();
    expect(row!.activity).toBe("hithere");
  });
});

describe("age confirmation", () => {
  it("refuses a sign-up that does not confirm being over 13", async () => {
    for (const over13 of [undefined, false, "true"]) {
      const r = await api("POST", "/v1/register", { body: { username: "tooyoung", password: "correct-horse", invite: await mkInvite(), over13 } });
      expect(r.body.error.code).toBe("age_required");
    }
  });
});
