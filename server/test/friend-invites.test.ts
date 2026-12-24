import { SELF, createScheduledController, env } from "cloudflare:test";
import worker from "../src/index";
import { beforeEach, describe, expect, it } from "vitest";

let ip = 0;
async function api(method: string, path: string, o: { token?: string; body?: unknown; ip?: string; ua?: string } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": o.ip ?? `10.7.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}` };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.ua) headers["user-agent"] = o.ua;
  let body: BodyInit | undefined;
  if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
  const res = await SELF.fetch(`https://api.test${path}`, { method, headers, body });
  return { status: res.status, body: (await res.json()) as any };
}

beforeEach(async () => {
  await env.DB.batch(["friend_invites", "presence_join", "friendships", "skins", "invites", "sessions", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

let admin = "";
async function user(name: string, first = false): Promise<string> {
  let invite = "setup-secret-123";
  if (!first) invite = (await api("POST", "/v1/admin/invites", { token: admin, body: { days: 7 } })).body.codes[0];
  const r = await api("POST", "/v1/register", { body: { username: name, password: "correct-horse", invite, over13: true } });
  expect(r.status).toBe(201);
  if (first) admin = r.body.token;
  return r.body.token;
}
const create = (token: string, body: unknown = {}) => api("POST", "/v1/friend-invites", { token, body });
const lookup = (code: string, token?: string) => api("POST", "/v1/friend-invites/lookup", { token, body: { code } });
const redeem = (code: string, token?: string) => api("POST", "/v1/friend-invites/redeem", { token, body: { code } });
const friendsOf = async (token: string) => (await api("GET", "/v1/friends", { token })).body.friends.map((f: any) => f.username);
const userId = async (name: string) => (await env.DB.prepare("SELECT id FROM users WHERE username_lower = ?").bind(name).first<{ id: number }>())!.id;

describe("invitation links", () => {
  it("creates a code that is stored hashed and needs a session", async () => {
    const ana = await user("ana", true);
    const r = await create(ana);
    expect(r.status).toBe(201);
    expect(r.body.code).toMatch(/^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
    expect(r.body.url).toBe(`https://api.test/i/${r.body.code}`);
    expect(r.body.link).toBe(`litoral://invite/${r.body.code}`);
    expect(r.body.expiresAt - Math.floor(Date.now() / 1000)).toBeGreaterThan(6 * 86400);
    const row = await env.DB.prepare("SELECT * FROM friend_invites").first();
    expect(JSON.stringify(row)).not.toContain(r.body.code.replaceAll("-", ""));
    expect((await api("POST", "/v1/friend-invites", { body: {} })).status).toBe(401);
    for (const days of [0, 15, 1.5, "7"]) expect((await create(ana, { days })).body.error.code).toBe("bad_days");
  });

  it("shows who invites and whether they host, never where", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    const { code } = (await create(ana)).body;
    const manifest = { name: "Pack", mcVersion: "1.21.1", loader: "fabric", loaderVersion: null, modpack: null, mods: [] };
    expect((await lookup(code)).body).toMatchObject({ inviter: { username: "ana", skinUrl: null }, hosting: false, relation: "anonymous", used: false });
    await api("PUT", "/v1/presence", { token: ana, body: { status: "online", join: { address: "secret.tun.ply.gg", manifest } } });
    for (const token of [undefined, beto]) {
      const got = await lookup(code.toLowerCase().replaceAll("-", ""), token);
      expect(got.body.hosting).toBe(true);
      expect(JSON.stringify(got.body)).not.toContain("ply.gg");
    }
    expect((await lookup(code, beto)).body.relation).toBe("none");
    expect((await lookup(code, ana)).body.relation).toBe("self");
    await api("PUT", "/v1/presence", { token: ana, body: { status: "invisible", join: { address: "secret.tun.ply.gg", manifest } } });
    expect((await lookup(code)).body.hosting).toBe(false);
    expect((await lookup("AAAA-AAAA-AAAA-AAAA")).body.error.code).toBe("invite_invalid");
    expect((await lookup("nope")).status).toBe(404);
    expect((await lookup(code, "not-a-token")).status).toBe(401);
  });

  it("makes friends once, and repeating it is harmless", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    const eve = await user("eve");
    const { code } = (await create(ana)).body;
    expect((await redeem(code)).status).toBe(401);
    expect((await redeem(code, ana)).body.error.code).toBe("self");
    expect((await redeem(code, beto)).body).toEqual({ status: "accepted", username: "ana", already: false });
    expect(await friendsOf(ana)).toEqual(["beto"]);
    expect(await friendsOf(beto)).toEqual(["ana"]);
    expect((await redeem(code, beto)).body.already).toBe(true);
    expect((await lookup(code, beto)).body).toMatchObject({ relation: "friends", used: true });
    expect((await lookup(code, ana)).body.used).toBe(true);
    // spent: nothing for anyone else
    expect((await redeem(code, eve)).body.error.code).toBe("invite_invalid");
    expect((await lookup(code, eve)).body.error.code).toBe("invite_invalid");
    expect((await lookup(code)).status).toBe(404);
    expect((await api("GET", "/v1/friend-invites", { token: ana })).body.invites[0]).toMatchObject({ usedBy: "beto" });
    // unfriended: the old link does not bring them back
    await api("DELETE", "/v1/friends/beto", { token: ana });
    expect((await redeem(code, beto)).body.error.code).toBe("invite_invalid");
    expect((await lookup(code, beto)).status).toBe(404);
  });

  it("accepts a pending request, and is not spent on existing friends", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    const eve = await user("eve");
    await api("POST", "/v1/friends/requests", { token: beto, body: { username: "ana" } });
    const { code } = (await create(ana)).body;
    expect((await redeem(code, beto)).body.already).toBe(false);
    expect(await friendsOf(beto)).toEqual(["ana"]);
    const second = (await create(ana)).body.code;
    expect((await redeem(second, beto)).body.already).toBe(true);
    expect((await redeem(second, eve)).body.already).toBe(false);
    expect(await friendsOf(ana)).toEqual(["beto", "eve"]);
  });

  it("gives one friendship when two people race for a code", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    const eve = await user("eve");
    const { code } = (await create(ana)).body;
    const both = await Promise.all([redeem(code, beto), redeem(code, eve)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
    expect((await friendsOf(ana)).length).toBe(1);
  });

  it("can be revoked by its creator only, and expires", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    const a = (await create(ana)).body;
    expect((await api("DELETE", `/v1/friend-invites/${a.id}`, { token: beto })).status).toBe(404);
    expect((await api("DELETE", `/v1/friend-invites/${a.id}`, { token: ana })).status).toBe(200);
    expect((await redeem(a.code, beto)).body.error.code).toBe("invite_invalid");
    const b = (await create(ana, { days: 1 })).body;
    await env.DB.prepare("UPDATE friend_invites SET expires_at = 5").run();
    expect((await redeem(b.code, beto)).body.error.code).toBe("invite_invalid");
    expect((await api("GET", "/v1/friend-invites", { token: ana })).body.invites).toEqual([]);
    await worker.scheduled(createScheduledController({ cron: "17 4 * * *" }), env);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM friend_invites").first<{ n: number }>())?.n).toBe(0);
  });

  it("limits how many wait at once and how often they are made or looked up", async () => {
    const ana = await user("ana", true);
    for (let i = 0; i < 10; i++) expect((await create(ana)).status).toBe(201);
    expect((await create(ana)).body.error.code).toBe("invite_limit");
    // the windows are used up directly: making every request is slow and proves nothing more
    await env.DB.prepare("UPDATE rate_limits SET count = 20 WHERE key = ?").bind(`finv:${await userId("ana")}`).run();
    expect((await create(ana)).body.error.code).toBe("rate_limited");
    const from = () => api("POST", "/v1/friend-invites/lookup", { body: { code: "AAAA-AAAA-AAAA-AAAA" }, ip: "10.200.0.1" });
    expect((await from()).status).toBe(404);
    await env.DB.prepare("UPDATE rate_limits SET count = 60 WHERE key = 'finvl:10.200.0.1'").run();
    expect((await from()).status).toBe(429);
  });

  const limitRow = (key: string) => env.DB.prepare("SELECT count FROM rate_limits WHERE key = ?").bind(key).first<{ count: number }>();

  it("costs no D1 write to look up or view a valid link, and counts only misses", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    const { code } = (await create(ana)).body;
    await env.DB.prepare("DELETE FROM rate_limits").run();
    const ip = "10.201.0.1";
    for (let i = 0; i < 5; i++) expect((await api("POST", "/v1/friend-invites/lookup", { body: { code }, ip })).status).toBe(200);
    expect((await api("POST", "/v1/friend-invites/lookup", { token: beto, body: { code }, ip })).status).toBe(200);
    // malformed codes never reach the database: nothing to count, nothing to write
    expect((await api("POST", "/v1/friend-invites/lookup", { body: { code: "junk" }, ip })).status).toBe(404);
    expect(await limitRow(`finvl:${ip}`)).toBeNull();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_limits").first<{ n: number }>())?.n).toBe(0);
    // the invitation page is static
    expect((await SELF.fetch(`https://api.test/i/${code}`)).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_limits").first<{ n: number }>())?.n).toBe(0);
    // well-formed misses are what brute force looks like: those are counted
    for (let i = 0; i < 3; i++) expect((await api("POST", "/v1/friend-invites/lookup", { body: { code: "BBBB-BBBB-BBBB-BBBB" }, ip })).status).toBe(404);
    expect((await limitRow(`finvl:${ip}`))?.count).toBe(3);
    // a valid lookup from a blocked IP is refused too, and still counts nothing more
    await env.DB.prepare("UPDATE rate_limits SET count = 60 WHERE key = ?").bind(`finvl:${ip}`).run();
    expect((await api("POST", "/v1/friend-invites/lookup", { body: { code }, ip })).status).toBe(429);
    expect((await limitRow(`finvl:${ip}`))?.count).toBe(60);
    // the window reopens
    await env.DB.prepare("UPDATE rate_limits SET window_start = 1 WHERE key = ?").bind(`finvl:${ip}`).run();
    expect((await api("POST", "/v1/friend-invites/lookup", { body: { code }, ip })).status).toBe(200);
    expect((await api("POST", "/v1/friend-invites/lookup", { body: { code: "CCCC-CCCC-CCCC-CCCC" }, ip })).status).toBe(404);
    expect((await limitRow(`finvl:${ip}`))?.count).toBe(1);
  });

  it("redeems with one counter write, and repeating a spent link or bad input writes none", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    const key = `finvr:${await userId("beto")}`;
    const { code } = (await create(ana)).body;
    await env.DB.prepare("DELETE FROM rate_limits").run();
    expect((await redeem("junk", beto)).status).toBe(404);
    expect(await limitRow(key)).toBeNull();
    expect((await redeem(code, beto)).body.already).toBe(false);
    expect((await limitRow(key))?.count).toBe(1);
    expect((await redeem(code, beto)).body.already).toBe(true);
    expect((await limitRow(key))?.count).toBe(1);
    expect((await redeem("DDDD-DDDD-DDDD-DDDD", beto)).status).toBe(404);
    expect((await limitRow(key))?.count).toBe(2);
    await env.DB.prepare("UPDATE rate_limits SET count = 20 WHERE key = ?").bind(key).run();
    expect((await redeem(code, beto)).body.error.code).toBe("rate_limited");
  });

  it("makes bad input and a full quota cost no more than the attempt", async () => {
    const ana = await user("ana", true);
    const key = `finv:${await userId("ana")}`;
    await env.DB.prepare("DELETE FROM rate_limits").run();
    expect((await create(ana, { days: 99 })).body.error.code).toBe("bad_days");
    expect(await limitRow(key)).toBeNull();
    expect((await create(ana)).status).toBe(201);
    expect((await limitRow(key))?.count).toBe(1);
  });

  it("respects the friend limit on both sides", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    const { code } = (await create(ana)).body;
    const [a, b] = [await userId("ana"), await userId("beto")];
    const fill = async (id: number) => {
      await env.DB.prepare("DELETE FROM friendships").run();
      await env.DB.prepare(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO users (username, username_lower, password_hash, created_at, uuid) SELECT 'f' || ?1 || '_' || i, 'f' || ?1 || '_' || i, 'x', 0, 'u' || ?1 || '_' || i FROM n",
      ).bind(id).run();
      await env.DB.prepare("INSERT INTO friendships (requester_id, addressee_id, pair_key, status, created_at) SELECT ?1, id, ?1 || ':' || id, 'accepted', 0 FROM users WHERE username LIKE 'f' || ?1 || '!_%' ESCAPE '!'").bind(id).run();
    };
    await fill(b);
    expect((await redeem(code, beto)).body.error.code).toBe("friend_limit");
    await fill(a);
    expect((await redeem(code, beto)).body.error.code).toBe("inviter_friend_limit");
    expect((await lookup(code)).body.used).toBe(false);
  });

  it("dies with a sanction and with the account", async () => {
    await user("root", true);
    const ana = await user("ana");
    const beto = await user("beto");
    const a = (await create(ana)).body.code;
    // a sanction in the database alone already hides it
    await env.DB.prepare("UPDATE users SET blocked_until = 0, blocked_reason = 'x' WHERE username_lower = 'ana'").run();
    expect((await lookup(a)).body.error.code).toBe("invite_invalid");
    expect((await redeem(a, beto)).body.error.code).toBe("invite_invalid");
    await env.DB.prepare("UPDATE users SET blocked_until = NULL WHERE username_lower = 'ana'").run();
    // the admin's block removes what was waiting, so lifting it does not bring the link back
    expect((await api("POST", "/v1/admin/users/ana/block", { token: admin, body: { reason: "spam", days: 1 } })).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM friend_invites").first<{ n: number }>())?.n).toBe(0);
    // a sanctioned account cannot redeem
    const c = (await create(beto)).body.code;
    const eve = await user("eve");
    await env.DB.prepare("UPDATE users SET blocked_until = 0, blocked_reason = 'x' WHERE username_lower = 'eve'").run();
    expect((await redeem(c, eve)).body.error.code).toBe("account_banned");
    expect((await api("DELETE", "/v1/me", { token: beto, body: { password: "correct-horse" } })).status).toBe(200);
    expect((await lookup(c)).status).toBe(404);
  });

  it("asks old launchers to update", async () => {
    const ana = await user("ana", true);
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('minVersion', '\"9.0.0\"', 0)").run();
    const { resetSettingsCache } = await import("../src/settings");
    resetSettingsCache();
    expect((await api("POST", "/v1/friend-invites", { token: ana, body: {}, ua: "LitoralLauncher/0.1.36" })).status).toBe(426);
    expect((await api("POST", "/v1/friend-invites/lookup", { body: { code: "x" }, ua: "LitoralLauncher/0.1.36" })).status).toBe(426);
    await env.DB.prepare("DELETE FROM settings").run();
    resetSettingsCache();
  });

  it("serves the invitation page for any code", async () => {
    const res = await SELF.fetch("https://api.test/i/ABCD-EFGH-JKLM-NPQR");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(await res.text()).toContain("/invite.js");
  });
});
