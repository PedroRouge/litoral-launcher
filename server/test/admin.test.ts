import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetSettingsCache } from "../src/settings";

let ip = 0;
async function api(method: string, path: string, o: { token?: string; body?: unknown; ua?: string } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}` };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.ua) headers["user-agent"] = o.ua;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const res = await SELF.fetch(`https://api.test${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  return { status: res.status, body: (await res.json()) as any };
}

let admin = "";
beforeEach(async () => {
  resetSettingsCache();
  admin = "";
  await env.DB.batch(["settings", "admin_audit", "news", "communities", "calls", "friendships", "banned_identities", "shared_servers", "messages", "game_invites", "attachments", "reactions", "ygg_tokens", "invites", "sessions", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

async function user(name: string): Promise<string> {
  const invite = admin ? (await api("POST", "/v1/admin/invites", { token: admin, body: { days: 7 } })).body.codes[0] : "setup-secret-123";
  const r = await api("POST", "/v1/register", { body: { username: name, password: "correct-horse", invite, over13: true } });
  expect(r.status).toBe(201);
  admin ||= r.body.token;
  return r.body.token;
}
const gameToken = async (name: string) =>
  (await api("POST", "/yggdrasil/authserver/authenticate", { body: { username: name, password: "correct-horse", over13: true } })).body.accessToken as string;
const set = (body: unknown) => api("PATCH", "/v1/admin/settings", { token: admin, body });

describe("admin only", () => {
  it("refuses anonymous callers, members and game tokens on every route", async () => {
    await user("root");
    const member = await user("member");
    const game = await gameToken("root");
    const routes: [string, string][] = [
      ["GET", "/v1/admin/users"], ["GET", "/v1/admin/settings"], ["PATCH", "/v1/admin/settings"], ["GET", "/v1/admin/usage"], ["GET", "/v1/admin/audit"],
      ["GET", "/v1/admin/communities"], ["DELETE", "/v1/admin/communities/1"], ["POST", "/v1/admin/storage/cleanup"], ["POST", "/v1/admin/news"],
      ["DELETE", "/v1/admin/news/1"], ["POST", "/v1/admin/users/root/block"], ["PUT", "/v1/admin/users/root/role"], ["POST", "/v1/admin/users/root/sessions/revoke"],
    ];
    for (const [method, path] of routes) {
      expect((await api(method, path)).status, path).toBe(401);
      expect((await api(method, path, { token: member })).status, path).toBe(403);
      expect((await api(method, path, { token: game })).status, path).toBe(401);
    }
  });
});

describe("sanctions", () => {
  it("applies on the website, the launcher and the game, with the reason, until lifted", async () => {
    await user("root");
    const web = await user("troll");
    const game = await gameToken("troll");
    expect((await api("POST", "/v1/admin/users/troll/block", { token: admin, body: {} })).body.error.code).toBe("bad_reason");
    expect((await api("POST", "/v1/admin/users/troll/block", { token: admin, body: { reason: "Insultos", days: 3 } })).status).toBe(200);
    for (const token of [web, game]) {
      const r = await api("GET", "/v1/friends", { token });
      expect([r.status, r.body.error.code, r.body.error.reason]).toEqual([403, "account_suspended", "Insultos"]);
      expect(r.body.error.until).toBeGreaterThan(0);
    }
    for (const [method, path] of [["GET", "/v1/calls"], ["GET", "/v1/shared"], ["GET", "/v1/messages/unread"], ["POST", "/v1/relay/ticket"], ["PUT", "/v1/presence"], ["POST", "/v1/voice/1/token"], ["POST", "/v1/game-invites"]] as const) {
      expect((await api(method, path, { token: game })).status, path).toBe(403);
    }
    expect((await api("POST", "/v1/login", { body: { username: "troll", password: "correct-horse", over13: true } })).body.error.code).toBe("account_suspended");
    // A wrong password says nothing about the sanction.
    expect((await api("POST", "/v1/login", { body: { username: "troll", password: "wrong-wrong-1", over13: true } })).body.error.code).toBe("bad_credentials");
    const ygg = await api("POST", "/yggdrasil/authserver/authenticate", { body: { username: "troll", password: "correct-horse", over13: true } });
    expect(ygg.status).toBe(403);
    expect(ygg.body.errorMessage).toContain("Insultos");
    expect((await api("POST", "/yggdrasil/authserver/refresh", { body: { accessToken: game } })).status).toBe(403);
    expect((await api("POST", "/yggdrasil/sessionserver/session/minecraft/join", { body: { accessToken: game, serverId: "abc", selectedProfile: "0".repeat(32) } })).status).toBe(403);
    expect((await api("DELETE", "/v1/admin/users/troll/block", { token: admin })).status).toBe(200);
    expect((await api("GET", "/v1/friends", { token: game })).status).toBe(200);
  });

  it("never sanctions an admin or oneself, and a banned account can still be erased", async () => {
    await user("root");
    await user("other");
    await api("PUT", "/v1/admin/users/other/role", { token: admin, body: { admin: true } });
    expect((await api("POST", "/v1/admin/users/other/block", { token: admin, body: { reason: "x" } })).body.error.code).toBe("target_is_admin");
    expect((await api("POST", "/v1/admin/users/root/block", { token: admin, body: { reason: "x" } })).body.error.code).toBe("self");
    await api("PUT", "/v1/admin/users/other/role", { token: admin, body: { admin: false } });
    await api("POST", "/v1/admin/users/other/block", { token: admin, body: { reason: "x" } });
    expect((await api("POST", "/v1/account/delete", { body: { username: "other", password: "nope-nope-1", over13: true } })).status).toBe(401);
    expect((await api("POST", "/v1/account/delete", { body: { username: "other", password: "correct-horse", over13: true } })).status).toBe(200);
  });

  it("removes the game invites of a deleted account", async () => {
    await user("root");
    await user("gone");
    const ids = (await env.DB.prepare("SELECT id FROM users ORDER BY id").all<{ id: number }>()).results.map((r) => r.id);
    await env.DB.prepare("INSERT INTO game_invites (from_id, to_id, address, created_at, expires_at) VALUES (?1, ?2, 'a.b', 1, 9999999999), (?2, ?1, 'c.d', 1, 9999999999)").bind(ids[0], ids[1]).run();
    expect((await api("POST", "/v1/account/delete", { body: { username: "gone", password: "correct-horse", over13: true } })).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM game_invites").first<{ n: number }>())!.n).toBe(0);
  });

  it("keeps a sanctioned name and email taken after the account is deleted", async () => {
    await user("root");
    await user("troll");
    await env.DB.prepare("UPDATE users SET email = 'troll@example.com' WHERE username_lower = 'troll'").run();
    await api("POST", "/v1/admin/users/troll/block", { token: admin, body: { reason: "x", days: 2 } });
    expect((await api("POST", "/v1/account/delete", { body: { username: "troll", password: "correct-horse", over13: true } })).status).toBe(200);
    const invite = (await api("POST", "/v1/admin/invites", { token: admin, body: { days: 7 } })).body.codes[0];
    const join = (username: string, email?: string) => api("POST", "/v1/register", { body: { username, password: "correct-horse", email, invite, over13: true } });
    expect((await join("Troll")).body.error.code).toBe("identity_blocked");
    expect((await join("another", "TROLL@example.com")).body.error.code).toBe("identity_blocked");
    await env.DB.prepare("UPDATE banned_identities SET until = 1").run();
    expect((await join("troll", "troll@example.com")).status).toBe(201);
  });

  it("closes every session on demand, the launcher's included", async () => {
    await user("root");
    const web = await user("maria");
    const game = await gameToken("maria");
    expect((await api("POST", "/v1/admin/users/maria/sessions/revoke", { token: admin })).status).toBe(200);
    expect((await api("GET", "/v1/me", { token: web })).status).toBe(401);
    expect((await api("GET", "/v1/friends", { token: game })).status).toBe(401);
  });

  it("keeps at least one admin", async () => {
    await user("root");
    await user("maria");
    expect((await api("PUT", "/v1/admin/users/root/role", { token: admin, body: { admin: false } })).body.error.code).toBe("self");
    expect((await api("DELETE", "/v1/me", { token: admin, body: { password: "correct-horse" } })).body.error.code).toBe("last_admin");
  });
});

describe("password reset by an admin", () => {
  const reset = (name: string) => api("POST", `/v1/admin/users/${name}/reset-password`, { token: admin });
  const login = (username: string, password: string) => api("POST", "/v1/login", { body: { username, password, over13: true } });

  it("only lets the temporary password be changed, and keeps telling the owner", async () => {
    await user("root");
    const old = await user("maria");
    const oldGame = await gameToken("maria");
    const temp = (await reset("maria")).body.temporaryPassword as string;
    expect((await api("GET", "/v1/me", { token: old })).status).toBe(401);
    expect((await api("GET", "/v1/friends", { token: oldGame })).status).toBe(401);
    const entered = (await login("maria", temp)).body;
    expect(entered.user).toMatchObject({ mustChangePassword: true, email: null, passwordResetAt: expect.any(Number) });
    for (const [method, path] of [["GET", "/v1/friends"], ["GET", "/v1/messages/unread"], ["GET", "/v1/messages?with=root"], ["GET", "/v1/files/1"], ["GET", "/v1/shared"], ["PATCH", "/v1/me"], ["DELETE", "/v1/me"], ["GET", "/v1/skin"]] as const) {
      expect((await api(method, path, { token: entered.token })).body.error?.code, path).toBe("password_change_required");
    }
    expect((await api("POST", "/yggdrasil/authserver/authenticate", { body: { username: "maria", password: temp, over13: true } })).status).toBe(403);
    expect((await api("POST", "/v1/account/delete", { body: { username: "maria", password: temp, over13: true } })).status).toBe(403);
    const change = (newPassword: string) => api("POST", "/v1/me/password", { token: entered.token, body: { password: temp, newPassword } });
    expect((await change(temp)).body.error.code).toBe("bad_password");
    const fresh = (await change("my-own-password")).body.token;
    const me = (await api("GET", "/v1/me", { token: fresh })).body.user;
    expect([me.mustChangePassword, me.passwordResetAt]).toEqual([undefined, entered.user.passwordResetAt]);
    expect((await api("GET", "/v1/messages/unread", { token: fresh })).body.passwordResetAt).toBe(entered.user.passwordResetAt);
    const record = (await api("GET", "/v1/admin/audit", { token: admin })).body.entries;
    expect(record.map((e: any) => [e.action, e.targetUser])).toContainEqual(["user.reset_password", "maria"]);
  });

  it("expires after a day", async () => {
    await user("root");
    await user("maria");
    const r = (await reset("maria")).body;
    const session = (await login("maria", r.temporaryPassword)).body.token;
    await env.DB.prepare("UPDATE users SET temp_password_until = 1 WHERE username_lower = 'maria'").run();
    expect((await login("maria", r.temporaryPassword)).body.error.code).toBe("temp_password_expired");
    expect((await api("GET", "/v1/me", { token: session })).body.error.code).toBe("temp_password_expired");
  });

  it("never reaches a former admin", async () => {
    await user("root");
    await user("other");
    const role = (value: boolean) => api("PUT", "/v1/admin/users/other/role", { token: admin, body: { admin: value } });
    await role(true);
    await role(false);
    expect((await reset("other")).body.error.code).toBe("target_is_admin");
  });

  it("hides earlier private messages and files from the reset account only", async () => {
    const root = await user("root");
    const maria = await user("maria");
    await api("POST", "/v1/friends/requests", { token: root, body: { username: "maria", over13: true } });
    const request = (await api("GET", "/v1/friends", { token: maria })).body.incoming[0].id;
    await api("POST", `/v1/friends/requests/${request}/accept`, { token: maria });
    const old = (await api("POST", "/v1/messages", { token: root, body: { username: "maria", text: "secreto", over13: true } })).body.id;
    await api("POST", "/v1/messages/reactions", { token: root, body: { username: "maria", id: old, emoji: "👍", over13: true } });
    const ids = await env.DB.prepare("SELECT a.id AS root, b.id AS maria FROM users a, users b WHERE a.username_lower = 'root' AND b.username_lower = 'maria'").first<{ root: number; maria: number }>();
    await env.DB.prepare("INSERT INTO attachments (id, owner_id, peer_id, path, name, mime, size, created_at) VALUES (1, ?, ?, 'p', 'f.png', 'image/png', 1, ?)").bind(ids!.root, ids!.maria, Math.floor(Date.now() / 1000)).run();
    const temp = (await reset("maria")).body.temporaryPassword as string;
    const session = (await login("maria", temp)).body.token;
    const fresh = (await api("POST", "/v1/me/password", { token: session, body: { password: temp, newPassword: "my-own-password" } })).body.token;
    const seen = (await api("GET", "/v1/messages?with=root&v=2", { token: fresh })).body;
    expect([seen.messages, seen.reactions]).toEqual([[], []]);
    expect((await api("GET", "/v1/messages/unread", { token: fresh })).body.unread).toEqual([]);
    expect((await api("GET", "/v1/files/1", { token: fresh })).body.error.code).toBe("file_gone");
    expect((await api("POST", "/v1/messages/reactions", { token: fresh, body: { username: "root", id: old, emoji: "👍", over13: true } })).status).toBe(404);
    expect((await api("POST", "/v1/messages", { token: fresh, body: { username: "root", text: "x", replyTo: old, over13: true } })).body.error.code).toBe("bad_reply");
    expect((await api("GET", "/v1/messages?with=maria", { token: root })).body.messages.map((m: any) => m.text)).toEqual(["secreto"]);
    // Sent afterwards: visible. The reset is moved back so both are not in the same second.
    await env.DB.prepare("UPDATE messages SET created_at = created_at - 20").run();
    await env.DB.prepare("UPDATE users SET password_reset_at = password_reset_at - 10 WHERE username_lower = 'maria'").run();
    await api("POST", "/v1/messages", { token: root, body: { username: "maria", text: "nuevo", over13: true } });
    expect((await api("GET", "/v1/messages?with=root", { token: fresh })).body.messages.map((m: any) => m.text)).toEqual(["nuevo"]);
  });

  it("never reaches another admin", async () => {
    await user("root");
    await user("other");
    await api("PUT", "/v1/admin/users/other/role", { token: admin, body: { admin: true } });
    expect((await reset("other")).body.error.code).toBe("target_is_admin");
    expect((await reset("root")).body.error.code).toBe("target_is_admin");
    expect((await login("other", "correct-horse")).status).toBe(200);
  });
});

describe("settings", () => {
  it("opens and closes registration without a deploy", async () => {
    await user("root");
    const join = (name: string) => api("POST", "/v1/register", { body: { username: name, password: "correct-horse", over13: true } });
    expect((await join("free1")).status).toBe(403);
    await set({ registrationOpen: true });
    expect((await join("free2")).status).toBe(201);
    await set({ registrationOpen: false });
    expect((await join("free3")).status).toBe(403);
  });

  it("enforces the switches, without errors on the polls", async () => {
    await user("root");
    const game = await gameToken("root");
    await set({ features: { voice: false, communities: false, sharing: false, uploads: false } });
    expect((await api("GET", "/v1/calls", { token: game })).body).toEqual({ call: null, signals: [] });
    expect((await api("GET", "/v1/voice/1", { token: game })).body).toEqual({ call: null, signals: [] });
    for (const [method, path] of [["POST", "/v1/calls"], ["POST", "/v1/voice/1/join"], ["POST", "/v1/communities"], ["GET", "/v1/channels/1/messages"], ["POST", "/v1/shared"], ["POST", "/v1/messages/files?with=a"]] as const) {
      const r = await api(method, path, { token: game, body: method === "GET" ? undefined : {} });
      expect([r.status, r.body.error.code], path).toEqual([503, "feature_disabled"]);
    }
    expect((await api("GET", "/v1/shared", { token: game })).status).toBe(200);
    expect((await api("POST", "/v1/calls/leave", { token: game, body: { id: 1 } })).status).toBe(200);
    const inbox = (await api("GET", "/v1/messages/unread", { token: game })).body;
    expect([inbox.communities, inbox.server.features.voice]).toEqual([[], false]);
  });

  it("lets whoever runs a shared server upload it while sharing is off", async () => {
    await user("root");
    const game = await gameToken("root");
    const me = (await env.DB.prepare("SELECT id FROM users").first<{ id: number }>())!.id;
    await env.DB.prepare("INSERT INTO shared_servers (id, owner_id, name, mc_version, loader, lock_user, lock_token, lock_until, created_at, updated_at) VALUES ('abcdefgh', ?, 's', '1.21', 'vanilla', ?, 't', 0, 0, 0)").bind(me, me).run();
    await set({ features: { sharing: false } });
    for (const path of ["plan", "commit"]) {
      expect((await api("POST", `/v1/shared/abcdefgh/${path}`, { token: game, body: {} })).body.error?.code, path).not.toBe("feature_disabled");
    }
    expect((await api("POST", "/v1/shared/abcdefgh/lock", { token: game, body: {} })).body.error.code).toBe("feature_disabled");
    await env.DB.prepare("UPDATE shared_servers SET lock_user = NULL").run();
    expect((await api("POST", "/v1/shared/abcdefgh/commit", { token: game, body: {} })).body.error.code).toBe("feature_disabled");
  });

  it("validates limits against the hard caps and applies them", async () => {
    await user("root");
    expect((await set({ limits: { maxFileBytes: 50 * 1024 * 1024 } })).body.error.code).toBe("bad_setting");
    expect((await set({ limits: { nope: 1 } })).status).toBe(400);
    expect((await set({ surprise: true })).status).toBe(400);
    expect((await set({ limits: { communitiesOwned: 0 } })).status).toBe(200);
    expect((await api("POST", "/v1/communities", { token: await gameToken("root"), body: { name: "x" } })).body.error.code).toBe("owned_limit");
  });

  it("turns away older launchers, never the website or the status", async () => {
    await user("root");
    const game = await gameToken("root");
    await set({ minVersion: "0.2.0", notice: { text: "Mantenimiento el sábado", level: "warning" } });
    const old = await api("GET", "/v1/friends", { token: game, ua: "LitoralLauncher/0.1.35" });
    expect([old.status, old.body.error.code, old.body.error.minVersion]).toEqual([426, "launcher_outdated", "0.2.0"]);
    expect((await api("GET", "/v1/friends", { token: game, ua: "LitoralLauncher/0.2.0" })).status).toBe(200);
    expect((await api("GET", "/v1/friends", { token: admin, ua: "Mozilla/5.0" })).status).toBe(200);
    const status = (await api("GET", "/v1/status", { ua: "LitoralLauncher/0.1.0" })).body;
    expect([status.minVersion, status.notice.text]).toEqual(["0.2.0", "Mantenimiento el sábado"]);
    expect((await api("PUT", "/v1/presence", { token: game, ua: "LitoralLauncher/0.2.0", body: {} })).body.server.notice.level).toBe("warning");
  });

  it("never takes a running shared server away from an older launcher", async () => {
    await user("root");
    const game = await gameToken("root");
    const me = (await env.DB.prepare("SELECT id FROM users").first<{ id: number }>())!.id;
    const id = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
    await env.DB.prepare("INSERT INTO shared_servers (id, owner_id, name, mc_version, loader, lock_user, lock_token, lock_until, created_at, updated_at) VALUES (?, ?, 's', '1.21', 'vanilla', ?, 't', 4000000000, 0, 0)").bind(id, me, me).run();
    await env.DB.prepare("INSERT INTO shared_members (shared_id, user_id, created_at) VALUES (?, ?, 0)").bind(id, me).run();
    await set({ minVersion: "9.0.0" });
    const old = (method: string, path: string, body: unknown = {}) => api(method, path, { token: game, ua: "LitoralLauncher/0.1.35", body });
    expect((await old("PUT", `/v1/shared/${id}/lock`, { token: "t" })).status).toBe(200);
    expect((await old("POST", `/v1/shared/${id}/plan`)).status).not.toBe(426);
    expect((await old("POST", "/v1/relay/ticket")).status).not.toBe(426);
    expect((await old("DELETE", `/v1/shared/${id}/lock`, { token: "t" })).status).toBe(200);
    // Once the turn is gone, an old launcher cannot take or keep another.
    expect((await old("PUT", `/v1/shared/${id}/lock`, { token: "t" })).status).toBe(426);
    expect((await old("POST", `/v1/shared/${id}/lock`)).status).toBe(426);
  });
});

describe("news, moderation and the record", () => {
  it("publishes plain text with https links only", async () => {
    await user("root");
    const make = (body: object) => api("POST", "/v1/admin/news", { token: admin, body: { title: "Hola", body: "Primera novedad", ...body } });
    expect((await make({ body: "<img src=x onerror=a()>" })).body.error.code).toBe("bad_news");
    for (const link of ["http://a.com", "javascript:alert(1)", "https://u:p@a.com"]) expect((await make({ link })).body.error.code, link).toBe("bad_link");
    const id = (await make({ link: "https://example.com/a" })).body.id;
    expect((await api("PATCH", `/v1/admin/news/${id}`, { token: admin, body: { title: "Cambiado", link: null } })).status).toBe(200);
    const list = (await api("GET", "/v1/news")).body;
    expect(list.news).toMatchObject([{ id, title: "Cambiado", body: "Primera novedad", link: null }]);
    expect((await api("GET", "/v1/status")).body.newsRev).toBe(list.rev);
    expect((await api("DELETE", `/v1/admin/news/${id}`, { token: admin })).status).toBe(200);
    expect((await api("GET", "/v1/news")).body.news).toEqual([]);
  });

  it("moderates communities without showing messages, and records it without content", async () => {
    await user("root");
    const owner = await user("owner");
    const made = (await api("POST", "/v1/communities", { token: owner, body: { name: "Mala" } })).body;
    await api("POST", `/v1/channels/${made.channelId}/messages`, { token: owner, body: { text: "privadisimo" } });
    const seen = JSON.stringify([
      (await api("GET", "/v1/admin/communities", { token: admin })).body,
      (await api("GET", `/v1/admin/communities/${made.id}`, { token: admin })).body,
    ]);
    expect(seen).not.toContain("privadisimo");
    expect((await api("DELETE", `/v1/admin/communities/${made.id}/members/owner`, { token: admin })).body.error.code).toBe("is_owner");
    expect((await api("PATCH", `/v1/admin/communities/${made.id}`, { token: admin, body: { name: "Buena" } })).status).toBe(200);
    expect((await api("DELETE", `/v1/admin/communities/${made.id}`, { token: admin })).status).toBe(200);
    const usage = (await api("GET", "/v1/admin/usage", { token: admin })).body;
    expect(usage.users.total).toBe(2);
    expect(usage.quotas.databaseBytes.used).toBeGreaterThan(0);
    const audit = (await api("GET", "/v1/admin/audit", { token: admin })).body.entries;
    expect(audit.map((e: any) => e.action)).toEqual(expect.arrayContaining(["community.rename", "community.delete"]));
    expect(JSON.stringify(audit)).not.toMatch(/privadisimo|Buena|Mala/);
  });
});
