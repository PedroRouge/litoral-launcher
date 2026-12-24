import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePng } from "../src/png";

let ip = 0;
async function call(method: string, path: string, o: { body?: unknown; token?: string; raw?: Uint8Array; ip?: string } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": o.ip ?? `10.7.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}` };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: BodyInit | undefined;
  if (o.raw) { headers["content-type"] = "image/png"; body = o.raw; }
  else if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
  const res = await SELF.fetch(`https://skins.test${path}`, { method, headers, body });
  const text = (res.headers.get("content-type") ?? "").startsWith("image/") ? "" : await res.text();
  const isJson = (res.headers.get("content-type") ?? "").includes("json");
  return { status: res.status, res, text, body: isJson && text ? JSON.parse(text) : null };
}
const ygg = (method: string, path: string, o: Parameters<typeof call>[2] = {}) => call(method, `/yggdrasil${path}`, o);

beforeEach(async () => {
  await env.DB.batch(["ygg_joins", "ygg_tokens", "friendships", "skins", "invites", "sessions", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

async function newUser(name = "steve", password = "correct-horse") {
  const first = (await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>())!.n === 0;
  let invite = "setup-secret-123";
  if (!first) {
    invite = `INV${name}`.toUpperCase();
    await env.DB.prepare("INSERT INTO invites (code, created_by, created_at, expires_at) VALUES (?, 0, 1, 9999999999)").bind(invite).run();
  }
  const r = await call("POST", "/v1/register", { body: { username: name, password, invite, over13: true } });
  expect(r.status).toBe(201);
  return r.body.token as string;
}

const login = async (username = "steve", password = "correct-horse", extra: object = {}) =>
  ygg("POST", "/authserver/authenticate", { body: { username, password, agent: { name: "Minecraft", version: 1, over13: true }, ...extra } });

function decodeTextures(prop: { value: string }) {
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(prop.value), (c) => c.charCodeAt(0))));
}

async function verifySignature(publicPem: string, value: string, signatureB64: string): Promise<boolean> {
  const der = Uint8Array.from(atob(publicPem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("spki", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" }, false, ["verify"]);
  const sig = Uint8Array.from(atob(signatureB64), (c) => c.charCodeAt(0));
  return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, new TextEncoder().encode(value));
}

afterEach(() => vi.useRealTimers());

describe("metadata", () => {
  it("publishes what authlib-injector needs", async () => {
    const r = await ygg("GET", "/");
    expect(r.status).toBe(200);
    expect(r.body.meta["feature.non_email_login"]).toBe(true);
    expect(r.body.meta.serverName).toBeTruthy();
    expect(r.body.skinDomains).toContain("skins.test");
    expect(r.body.signaturePublickey).toMatch(/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+-----END PUBLIC KEY-----\n$/);
  });
});

describe("authserver", () => {
  it("logs in by username and returns the bound profile", async () => {
    await newUser("Steve");
    const r = await login("steve", "correct-horse", { clientToken: "client-1", requestUser: true });
    expect(r.status).toBe(200);
    expect(r.body.clientToken).toBe("client-1");
    expect(r.body.accessToken.length).toBeGreaterThan(20);
    expect(r.body.selectedProfile).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), name: "Steve" });
    expect(r.body.availableProfiles).toEqual([r.body.selectedProfile]);
    expect(r.body.user.id).toMatch(/^[0-9a-f]{32}$/);
    // the UUID is stable across logins
    expect((await login()).body.selectedProfile.id).toBe(r.body.selectedProfile.id);
  });

  it("generates a clientToken when none is sent, and never stores the access token in clear", async () => {
    await newUser();
    const r = await login();
    expect(r.body.clientToken).toMatch(/^[0-9a-f]{32}$/);
    const rows = await env.DB.prepare("SELECT token_hash FROM ygg_tokens").all<{ token_hash: string }>();
    expect(rows.results.map((x) => x.token_hash)).not.toContain(r.body.accessToken);
  });

  it("refuses wrong passwords and unknown users with the standard error", async () => {
    await newUser();
    for (const r of [await login("steve", "wrong-pass-1"), await login("nobody", "whatever-1")]) {
      expect(r.status).toBe(403);
      expect(r.body).toEqual({ error: "ForbiddenOperationException", errorMessage: "Invalid credentials. Invalid username or password." });
    }
  });

  it("rate limits logins per account, even from different IPs", async () => {
    await newUser();
    // Limits count per 60 s window: a slow PC must not open a new one halfway through the loop.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await login("steve", "wrong-pass-1")).status;
    expect(last).toBe(429);
    const r = await login("steve", "correct-horse");
    expect(r.status).toBe(429);
    expect(r.body.error).toBe("TooManyRequestsException");
  });

  it("validates, refreshes (revoking the old token) and invalidates", async () => {
    await newUser();
    const a = (await login("steve", "correct-horse", { clientToken: "c1" })).body;
    expect((await ygg("POST", "/authserver/validate", { body: { accessToken: a.accessToken, clientToken: "c1" } })).status).toBe(204);
    expect((await ygg("POST", "/authserver/validate", { body: { accessToken: a.accessToken, clientToken: "other" } })).status).toBe(403);
    expect((await ygg("POST", "/authserver/validate", { body: { accessToken: "nope" } })).body.errorMessage).toBe("Invalid token.");

    const r = await ygg("POST", "/authserver/refresh", { body: { accessToken: a.accessToken, clientToken: "c1" } });
    expect(r.status).toBe(200);
    expect(r.body.clientToken).toBe("c1");
    expect(r.body.accessToken).not.toBe(a.accessToken);
    expect(r.body.selectedProfile).toEqual(a.selectedProfile);
    expect((await ygg("POST", "/authserver/validate", { body: { accessToken: a.accessToken } })).status).toBe(403);
    expect((await ygg("POST", "/authserver/validate", { body: { accessToken: r.body.accessToken } })).status).toBe(204);

    expect((await ygg("POST", "/authserver/invalidate", { body: { accessToken: r.body.accessToken } })).status).toBe(204);
    expect((await ygg("POST", "/authserver/validate", { body: { accessToken: r.body.accessToken } })).status).toBe(403);
    expect((await ygg("POST", "/authserver/invalidate", { body: { accessToken: "whatever" } })).status).toBe(204);
  });

  it("refuses to re-select a profile on a token that already has one", async () => {
    await newUser();
    const a = (await login()).body;
    const r = await ygg("POST", "/authserver/refresh", { body: { accessToken: a.accessToken, selectedProfile: a.selectedProfile } });
    expect(r.status).toBe(400);
    expect(r.body.errorMessage).toBe("Access token already has a profile assigned.");
    expect((await ygg("POST", "/authserver/validate", { body: { accessToken: a.accessToken } })).status).toBe(204);
  });

  it("expires tokens, caps them at 10 per user, and signs out everywhere", async () => {
    await newUser();
    const tokens: string[] = [];
    for (let i = 0; i < 11; i++) { await env.DB.prepare("DELETE FROM rate_limits").run(); tokens.push((await login()).body.accessToken); }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM ygg_tokens").first<{ n: number }>())!.n).toBe(10);
    expect((await ygg("POST", "/authserver/validate", { body: { accessToken: tokens[0] } })).status).toBe(403); // oldest evicted
    await env.DB.prepare("UPDATE ygg_tokens SET expires_at = 1").run();
    expect((await ygg("POST", "/authserver/validate", { body: { accessToken: tokens[10] } })).status).toBe(403);
    await env.DB.prepare("DELETE FROM rate_limits").run();
    const fresh = (await login()).body.accessToken;
    expect((await ygg("POST", "/authserver/signout", { body: { username: "steve", password: "wrong-pass-1", over13: true } })).status).toBe(403);
    expect((await ygg("POST", "/authserver/signout", { body: { username: "steve", password: "correct-horse", over13: true } })).status).toBe(204);
    expect((await ygg("POST", "/authserver/validate", { body: { accessToken: fresh } })).status).toBe(403);
  });
});

describe("sessionserver", () => {
  async function playerWithSkin() {
    const web = await newUser("Steve");
    const px = new Uint8Array(64 * 64 * 4).fill(200);
    const up = await call("PUT", "/v1/skin?model=slim", { token: web, raw: await encodePng(64, 64, px) });
    expect(up.status).toBe(200);
    const a = (await login()).body;
    return { a, hash: up.body.hash as string };
  }

  it("join then hasJoined returns a profile whose textures are signed with the published key", async () => {
    const { a, hash } = await playerWithSkin();
    const join = await ygg("POST", "/sessionserver/session/minecraft/join", { body: { accessToken: a.accessToken, selectedProfile: a.selectedProfile.id, serverId: "srv-abc" } });
    expect(join.status).toBe(204);
    const r = await ygg("GET", "/sessionserver/session/minecraft/hasJoined?username=steve&serverId=srv-abc");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: a.selectedProfile.id, name: "Steve" });
    const prop = r.body.properties[0];
    expect(prop.name).toBe("textures");
    const pub = (await ygg("GET", "/")).body.signaturePublickey;
    expect(await verifySignature(pub, prop.value, prop.signature)).toBe(true);
    expect(await verifySignature(pub, prop.value + "x", prop.signature)).toBe(false);

    const tex = decodeTextures(prop);
    expect(tex.profileId).toBe(a.selectedProfile.id);
    expect(tex.profileName).toBe("Steve");
    expect(tex.textures.SKIN.url).toBe(`https://skins.test/textures/${hash}`);
    expect(tex.textures.SKIN.metadata).toEqual({ model: "slim" });
    expect(tex.timestamp).toBeGreaterThan(1.6e12);
    // the URL the client will fetch really serves the image; its last path segment is the hash
    const img = await call("GET", new URL(tex.textures.SKIN.url).pathname);
    expect(img.res.headers.get("content-type")).toBe("image/png");
    expect(tex.textures.SKIN.url.split("/").pop()).toBe(hash);
  });

  it("omits model metadata for classic skins and the SKIN entry when there is none", async () => {
    const web = await newUser("Alex");
    const a = (await login("Alex")).body;
    const none = async () => {
      await ygg("POST", "/sessionserver/session/minecraft/join", { body: { accessToken: a.accessToken, selectedProfile: a.selectedProfile.id, serverId: crypto.randomUUID() } });
    };
    const sid = "no-skin";
    await ygg("POST", "/sessionserver/session/minecraft/join", { body: { accessToken: a.accessToken, selectedProfile: a.selectedProfile.id, serverId: sid } });
    expect(decodeTextures((await ygg("GET", `/sessionserver/session/minecraft/hasJoined?username=Alex&serverId=${sid}`)).body.properties[0]).textures).toEqual({});
    await call("PUT", "/v1/skin?model=classic", { token: web, raw: await encodePng(64, 64, new Uint8Array(64 * 64 * 4).fill(9)) });
    await ygg("POST", "/sessionserver/session/minecraft/join", { body: { accessToken: a.accessToken, selectedProfile: a.selectedProfile.id, serverId: "with-skin" } });
    const t = decodeTextures((await ygg("GET", "/sessionserver/session/minecraft/hasJoined?username=Alex&serverId=with-skin")).body.properties[0]);
    expect(t.textures.SKIN.metadata).toBeUndefined();
    void none;
  });

  it("only verifies a real, fresh, matching join, and only once", async () => {
    const { a } = await playerWithSkin();
    const joinBody = { accessToken: a.accessToken, selectedProfile: a.selectedProfile.id, serverId: "s1" };
    expect((await ygg("POST", "/sessionserver/session/minecraft/join", { body: { ...joinBody, selectedProfile: "0".repeat(32) } })).status).toBe(403);
    expect((await ygg("POST", "/sessionserver/session/minecraft/join", { body: { ...joinBody, accessToken: "bad" } })).status).toBe(403);
    expect((await ygg("GET", "/sessionserver/session/minecraft/hasJoined?username=steve&serverId=s1")).status).toBe(204); // nothing joined yet
    await ygg("POST", "/sessionserver/session/minecraft/join", { body: joinBody, ip: "198.51.100.7" });
    expect((await ygg("GET", "/sessionserver/session/minecraft/hasJoined?username=steve&serverId=other")).status).toBe(204);
    expect((await ygg("GET", "/sessionserver/session/minecraft/hasJoined?username=someoneelse&serverId=s1")).status).toBe(204);
    expect((await ygg("GET", "/sessionserver/session/minecraft/hasJoined?username=steve&serverId=s1&ip=203.0.113.99")).status).toBe(204); // proxy check
    expect((await ygg("GET", "/sessionserver/session/minecraft/hasJoined?username=STEVE&serverId=s1&ip=198.51.100.7")).status).toBe(200);
    expect((await ygg("GET", "/sessionserver/session/minecraft/hasJoined?username=steve&serverId=s1")).status).toBe(204); // replay
    await ygg("POST", "/sessionserver/session/minecraft/join", { body: joinBody });
    await env.DB.prepare("UPDATE ygg_joins SET created_at = created_at - 60").run();
    expect((await ygg("GET", "/sessionserver/session/minecraft/hasJoined?username=steve&serverId=s1")).status).toBe(204); // stale
  });

  it("returns profiles by UUID, signed only on request, and by name in batch", async () => {
    const { a } = await playerWithSkin();
    const id = a.selectedProfile.id;
    const plain = await ygg("GET", `/sessionserver/session/minecraft/profile/${id}`);
    expect(plain.body.properties[0].signature).toBeUndefined();
    const signed = await ygg("GET", `/sessionserver/session/minecraft/profile/${id}?unsigned=false`);
    const pub = (await ygg("GET", "/")).body.signaturePublickey;
    expect(await verifySignature(pub, signed.body.properties[0].value, signed.body.properties[0].signature)).toBe(true);
    expect((await ygg("GET", `/sessionserver/session/minecraft/profile/${"a".repeat(32)}`)).status).toBe(204);
    const batch = await ygg("POST", "/api/profiles/minecraft", { body: ["STEVE", "ghost"] });
    expect(batch.body).toEqual([{ id, name: "Steve" }]);
    const bulk = await ygg("POST", "/minecraftservices/minecraft/profile/lookup/bulk/byname", { body: ["steve", "ghost"] });
    expect(bulk.body).toEqual([{ id, name: "Steve" }]);
    const one = await ygg("GET", "/minecraftservices/minecraft/profile/lookup/name/sTeVe");
    expect(one.body).toEqual({ id, name: "Steve" });
    expect((await ygg("GET", "/minecraftservices/minecraft/profile/lookup/name/ghost")).status).toBe(404);
    // The path a real 1.21.11 server asks for through authlib-injector.
    expect((await ygg("GET", "/api/minecraft/profile/lookup/name/steve")).body).toEqual({ id, name: "Steve" });
    expect((await ygg("POST", "/api/minecraft/profile/lookup/bulk/byname", { body: ["steve"] })).body).toEqual([{ id, name: "Steve" }]);
  });

  it("answers the old name lookup the Rust client makes: {id, name}, 404 when there is no such player", async () => {
    const { a } = await playerWithSkin();
    const id = a.selectedProfile.id;
    const before = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM ygg_tokens) t, (SELECT COUNT(*) FROM ygg_joins) j").first();
    const hit = await ygg("GET", "/api/users/profiles/minecraft/sTeVe");
    expect(hit.status).toBe(200);
    expect(hit.body).toEqual({ id, name: "Steve" });
    expect((await ygg("GET", "/api/users/profiles/minecraft/ghost")).status).toBe(404);
    expect((await ygg("GET", "/api/users/profiles/minecraft/" + "a".repeat(17))).status).toBe(404); // longer than a name
    expect((await ygg("GET", "/api/users/profiles/minecraft/st%20eve")).status).toBe(404);
    expect((await ygg("POST", "/api/users/profiles/minecraft/steve", { body: {} })).status).toBe(404); // reading only
    expect(await env.DB.prepare("SELECT (SELECT COUNT(*) FROM ygg_tokens) t, (SELECT COUNT(*) FROM ygg_joins) j").first()).toEqual(before);
  });

  it("gives profiles to accounts created before the uuid column existed", async () => {
    await newUser("legacy");
    await env.DB.prepare("UPDATE users SET uuid = NULL").run();
    const r = await login("legacy");
    expect(r.body.selectedProfile.id).toMatch(/^[0-9a-f]{32}$/);
    expect((await env.DB.prepare("SELECT uuid FROM users WHERE username = 'legacy'").first<{ uuid: string }>())!.uuid).toBe(r.body.selectedProfile.id);
  });
});

describe("routing", () => {
  it("answers unknown yggdrasil paths in the Yggdrasil error format", async () => {
    const r = await ygg("GET", "/nothing");
    expect(r.status).toBe(404);
    expect(r.body.error).toBe("Not Found");
  });
});
