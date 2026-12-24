import { SELF, env } from "cloudflare:test";
import worker from "../src/index";
import { beforeEach, describe, expect, it } from "vitest";
import { chunk, encodePng } from "../src/png";

let ip = 0;
async function api(method: string, path: string, o: { token?: string; body?: unknown; raw?: Uint8Array; ip?: string } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": o.ip ?? `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}` };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: BodyInit | undefined;
  if (o.raw) { headers["content-type"] = "image/png"; body = o.raw; }
  else if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
  const res = await SELF.fetch(`https://api.test${path}`, { method, headers, body });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, res, body: type.includes("json") ? ((await res.json()) as any) : null };
}

const SKIN_RGBA = (w: number, h: number) => {
  const px = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) px.set([(i * 7) % 256, (i * 13) % 256, 90, 255], i * 4);
  return px;
};
const png = (w: number, h: number, extra: Uint8Array[] = []) => encodePng(w, h, SKIN_RGBA(w, h), extra);

beforeEach(async () => {
  await env.DB.batch(["game_invites", "friendships", "skins", "invites", "sessions", "ygg_tokens", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

async function bootstrapAdmin() {
  const r = await api("POST", "/v1/register", { body: { username: "boss", password: "correct-horse", invite: "setup-secret-123", over13: true } });
  expect(r.status).toBe(201);
  return r.body.token as string;
}
async function newInvite(admin: string, days = 7): Promise<string> {
  const r = await api("POST", "/v1/admin/invites", { token: admin, body: { days } });
  return r.body.codes[0];
}
async function joinWith(code: string, username: string, extra: object = {}) {
  return api("POST", "/v1/register", { body: { username, password: "correct-horse", invite: code, ...extra, over13: true } });
}

describe("first account", () => {
  it("needs the setup secret and becomes admin", async () => {
    expect((await api("POST", "/v1/register", { body: { username: "boss", password: "correct-horse", over13: true } })).body.error.code).toBe("setup_code");
    expect((await api("POST", "/v1/register", { body: { username: "boss", password: "correct-horse", invite: "guess", over13: true } })).status).toBe(403);
    const token = await bootstrapAdmin();
    expect((await api("GET", "/v1/me", { token })).body.user.isAdmin).toBe(true);
  });

  it("stops accepting the setup secret once someone exists", async () => {
    await bootstrapAdmin();
    expect((await joinWith("setup-secret-123", "sneaky")).body.error.code).toBe("bad_invite");
  });
});

describe("invites", () => {
  it("are single use, case-insensitive, and the new user is not admin", async () => {
    const admin = await bootstrapAdmin();
    const code = await newInvite(admin);
    expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    const ok = await joinWith(code.toLowerCase(), "friend1");
    expect(ok.status).toBe(201);
    expect(ok.body.user.isAdmin).toBe(false);
    expect((await joinWith(code, "friend2")).body.error.code).toBe("bad_invite");
    const list = (await api("GET", "/v1/admin/invites", { token: admin })).body.invites;
    expect(list[0]).toMatchObject({ code, usedBy: "friend1" });
  });

  it("rejects unknown and expired codes, and a taken name does not burn the code", async () => {
    const admin = await bootstrapAdmin();
    expect((await joinWith("NOPE-NOPE1", "friend1")).body.error.code).toBe("bad_invite");
    const code = await newInvite(admin);
    await env.DB.prepare("UPDATE invites SET expires_at = 5 WHERE code = ?").bind(code).run();
    expect((await joinWith(code, "friend1")).body.error.code).toBe("bad_invite");
    const code2 = await newInvite(admin);
    expect((await joinWith(code2, "BOSS")).status).toBe(409);
    expect((await joinWith(code2, "friend1")).status).toBe(201);
  });

  it("can be created, listed and revoked only by admins", async () => {
    const admin = await bootstrapAdmin();
    const member = (await joinWith(await newInvite(admin), "friend1")).body.token;
    expect((await api("POST", "/v1/admin/invites", { token: member, body: {} })).status).toBe(403);
    expect((await api("GET", "/v1/admin/invites", { token: member })).status).toBe(403);
    expect((await api("GET", "/v1/admin/users", { token: member })).status).toBe(403);
    expect((await api("POST", "/v1/admin/invites", { token: admin, body: { count: 99 } })).status).toBe(400);
    const code = await newInvite(admin);
    expect((await api("DELETE", `/v1/admin/invites/${code}`, { token: member })).status).toBe(403);
    expect((await api("DELETE", `/v1/admin/invites/${code}`, { token: admin })).status).toBe(200);
    expect((await joinWith(code, "friend2")).body.error.code).toBe("bad_invite");
  });
});

describe("admin tools", () => {
  it("resets a password: old one stops working, sessions end, temporary one signs in", async () => {
    const admin = await bootstrapAdmin();
    const j = await joinWith(await newInvite(admin), "friend1");
    const r = await api("POST", "/v1/admin/users/friend1/reset-password", { token: admin });
    expect(r.status).toBe(200);
    expect((await api("GET", "/v1/me", { token: j.body.token })).status).toBe(401);
    expect((await api("POST", "/v1/login", { body: { username: "friend1", password: "correct-horse", over13: true } })).status).toBe(401);
    expect((await api("POST", "/v1/login", { body: { username: "friend1", password: r.body.temporaryPassword, over13: true } })).status).toBe(200);
    expect((await api("POST", "/v1/admin/users/ghost/reset-password", { token: admin })).status).toBe(404);
  });

  it("lists users without leaking hashes", async () => {
    const admin = await bootstrapAdmin();
    const r = await api("GET", "/v1/admin/users", { token: admin });
    expect(r.body.users.map((u: any) => u.username)).toEqual(["boss"]);
    expect(JSON.stringify(r.body)).not.toContain("pbkdf2");
  });
});

describe("email", () => {
  it("is optional, validated, and editable", async () => {
    const admin = await bootstrapAdmin();
    expect((await joinWith(await newInvite(admin), "friend1", { email: "not-an-email" })).body.error.code).toBe("bad_email");
    const j = await joinWith(await newInvite(admin), "friend2", { email: "pal@example.com" });
    expect(j.body.user.email).toBe("pal@example.com");
    expect((await api("PATCH", "/v1/me", { token: j.body.token, body: { email: "new@example.org" } })).status).toBe(200);
    expect((await api("GET", "/v1/me", { token: j.body.token })).body.user.email).toBe("new@example.org");
    expect((await api("PATCH", "/v1/me", { token: j.body.token, body: { email: null } })).body.email).toBeNull();
    expect((await joinWith(await newInvite(admin), "friend3")).body.user.email).toBeNull();
  });
});

describe("skins", () => {
  it("shows each player's skin in the friend list, or null", async () => {
    const admin = await bootstrapAdmin();
    const pal = (await joinWith(await newInvite(admin), "palone")).body.token as string;
    const up = await api("PUT", "/v1/skin", { token: admin, raw: await png(64, 64) });
    await api("POST", "/v1/friends/requests", { token: admin, body: { username: "palone", over13: true } });
    const pending = (await api("GET", "/v1/friends", { token: pal })).body;
    expect(pending.incoming[0].skinUrl).toBe(up.body.url);
    expect((await api("GET", "/v1/friends", { token: admin })).body.outgoing[0].skinUrl).toBeNull();
    await api("POST", `/v1/friends/requests/${pending.incoming[0].id}/accept`, { token: pal });
    expect((await api("GET", "/v1/friends", { token: pal })).body.friends[0].skinUrl).toBe(up.body.url);
    expect((await api("GET", "/v1/friends", { token: admin })).body.friends[0].skinUrl).toBeNull();
  });

  it("uploads, serves publicly by hash with long caching, and reports its own skin", async () => {
    const t = await bootstrapAdmin();
    const up = await api("PUT", "/v1/skin?model=slim", { token: t, raw: await png(64, 64) });
    expect(up.status).toBe(200);
    expect(up.body.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(up.body.url).toBe(`/textures/${up.body.hash}`);
    for (const path of [up.body.url, `/skins/${up.body.hash}.png`]) {
      const pub = await api("GET", path);
      expect(pub.status).toBe(200);
      expect(pub.res.headers.get("content-type")).toBe("image/png");
      expect(pub.res.headers.get("cache-control")).toContain("immutable");
    }
    expect((await api("GET", "/v1/skin", { token: t })).body.skin).toMatchObject({ model: "slim", hash: up.body.hash });
    const up2 = await api("PUT", "/v1/skin?model=classic", { token: t, raw: await png(64, 32) });
    expect(up2.body.hash).not.toBe(up.body.hash);
    expect((await api("GET", up.body.url)).status).toBe(404);
  });

  it("serves a re-encoded copy without metadata chunks or trailing bytes", async () => {
    const t = await bootstrapAdmin();
    const evil = await png(64, 64, [chunk("tEXt", new TextEncoder().encode("Comment\0hidden payload")), chunk("zTXt", new Uint8Array([1, 2, 3]))]);
    const withTail = new Uint8Array(evil.length + 6);
    withTail.set(evil);
    withTail.set(new TextEncoder().encode("PK\x03\x04!!"), evil.length);
    const up = await api("PUT", "/v1/skin", { token: t, raw: withTail });
    expect(up.status).toBe(200);
    const served = new Uint8Array(await (await api("GET", up.body.url)).res.arrayBuffer());
    const text = new TextDecoder("latin1").decode(served);
    expect(text).not.toContain("hidden payload");
    expect(text).not.toContain("tEXt");
    expect(text).not.toContain("PK");
    expect(served.length).toBeLessThan(withTail.length);
    // and it is still a valid PNG that survives the same checks
    expect((await api("PUT", "/v1/skin", { token: t, raw: served })).status).toBe(200);
  });

  it("rejects non-PNG, wrong sizes, corrupt data, PNG bombs, interlacing and bad models", async () => {
    const t = await bootstrapAdmin();
    const code = async (raw: Uint8Array, q = "") => (await api("PUT", `/v1/skin${q}`, { token: t, raw })).body?.error?.code;
    expect(await code(new TextEncoder().encode("GIF89a not a png at all, definitely not one, no way"))).toBe("bad_skin");
    expect(await code(await png(128, 128))).toBe("bad_skin_size");
    expect(await code(await png(64, 64), "?model=robot")).toBe("bad_model");
    // flipped byte in the pixel data breaks the CRC
    const corrupt = await png(64, 64);
    corrupt[corrupt.length - 20] ^= 0xff;
    expect(await code(corrupt)).toBe("bad_skin");
    // Structurally valid PNGs (correct CRCs) whose pixel data does not match the header.
    const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = (interlace = 0) => {
      const d = new Uint8Array(13);
      const v = new DataView(d.buffer);
      v.setUint32(0, 64); v.setUint32(4, 64); d[8] = 8; d[9] = 6; d[12] = interlace;
      return chunk("IHDR", d);
    };
    const deflate = async (n: number) => new Uint8Array(await new Response(new Blob([new Uint8Array(n)]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
    const build = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
    const end = chunk("IEND", new Uint8Array(0));
    const expected = 64 * (1 + 64 * 4);
    expect(await code(build(sig, ihdr(), chunk("IDAT", await deflate(100)), end))).toBe("bad_skin"); // too little data
    const bomb = await deflate(12 * 1024 * 1024); // 12 MB of zeros squeezed into a few KB
    expect(bomb.length).toBeLessThan(16 * 1024);
    expect(await code(build(sig, ihdr(), chunk("IDAT", bomb), end))).toBe("bad_skin");
    expect(await code(build(sig, ihdr(1), chunk("IDAT", await deflate(expected)), end))).toBe("bad_skin"); // interlaced
    // Positive control: the exact expected amount of data (all-zero rows are valid) is accepted, so the rejections above are about the mismatch.
    expect((await api("PUT", "/v1/skin", { token: t, raw: build(sig, ihdr(), chunk("IDAT", await deflate(expected)), end) })).status).toBe(200);
    expect((await api("PUT", "/v1/skin", { token: t, raw: new Uint8Array(20_000) })).status).toBe(413);
    expect((await api("PUT", "/v1/skin", { raw: await png(64, 64) })).status).toBe(401);
  });

  it("can be removed, and goes away with the account", async () => {
    const t = await bootstrapAdmin();
    const up = await api("PUT", "/v1/skin", { token: t, raw: await png(64, 64) });
    await api("DELETE", "/v1/skin", { token: t });
    expect((await api("GET", up.body.url)).status).toBe(404);
    await api("PUT", "/v1/skin", { token: t, raw: await png(64, 64) });
    await api("DELETE", "/v1/me", { token: t, body: { password: "correct-horse" } });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM skins").first<{ n: number }>())!.n).toBe(0);
  });
});


describe("open registration", () => {
  // SELF.fetch cannot see a changed env, so call the handler directly with the setting turned on.
  async function openApi(method: string, path: string, body: unknown, open: boolean) {
    const req = new Request(`https://api.test${path}`, {
      method,
      headers: { "content-type": "application/json", "cf-connecting-ip": `10.8.0.${(ip++ % 250) + 1}` },
      body: JSON.stringify(body),
    });
    const res = await worker.fetch(req, { ...env, OPEN_REGISTRATION: open ? "true" : "false" });
    return { status: res.status, body: (await res.json()) as any };
  }

  it("lets anyone sign up with just a username and password once an admin exists", async () => {
    await bootstrapAdmin();
    const closed = await openApi("POST", "/v1/register", { username: "walkin", password: "correct-horse", over13: true }, false);
    expect(closed.status).toBe(403);
    const r = await openApi("POST", "/v1/register", { username: "walkin", password: "correct-horse", over13: true }, true);
    expect(r.status).toBe(201);
    expect(r.body.user.isAdmin).toBe(false);
    const again = await openApi("POST", "/v1/register", { username: "WalkIn", password: "correct-horse", over13: true }, true);
    expect(again.status).toBe(409);
    // and the new account can sign in right away, which is what the launcher does
    const login = await api("POST", "/v1/login", { body: { username: "walkin", password: "correct-horse", over13: true } });
    expect(login.status).toBe(200);
  });

  it("never lets open registration create the first (admin) account", async () => {
    const r = await openApi("POST", "/v1/register", { username: "sneaky", password: "correct-horse", over13: true }, true);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("setup_code");
  });
});

describe("friends with the launcher's game token", () => {
  it("accepts a Yggdrasil token for friends and presence only", async () => {
    const admin = await bootstrapAdmin();
    const code = await newInvite(admin);
    const joined = await joinWith(code, "pal_one");
    expect(joined.status).toBe(201);
    const auth = await SELF.fetch("https://api.test/yggdrasil/authserver/authenticate", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.9.99.1" },
      body: JSON.stringify({ agent: { name: "Minecraft", version: 1 }, username: "pal_one", password: "correct-horse" }),
    });
    const game = ((await auth.json()) as any).accessToken as string;
    expect(game).toBeTruthy();

    const add = await api("POST", "/v1/friends/requests", { token: game, body: { username: "boss", over13: true } });
    expect(add.status).toBe(201);
    expect((await api("PUT", "/v1/presence", { token: game, body: { status: "online", activity: "Jugando ATM10" } })).status).toBe(200);
    const list = await api("GET", "/v1/friends", { token: game });
    expect(list.status).toBe(200);
    expect(list.body.outgoing.map((o: any) => o.username)).toEqual(["boss"]);
    // the boss (website session) sees the request and the friend's activity after accepting
    const seen = await api("GET", "/v1/friends", { token: admin });
    expect(seen.body.incoming[0].username).toBe("pal_one");
    expect((await api("POST", `/v1/friends/requests/${seen.body.incoming[0].id}/accept`, { token: admin })).status).toBe(200);
    expect((await api("GET", "/v1/friends", { token: admin })).body.friends[0].activity).toBe("Jugando ATM10");

    // not for anything else
    expect((await api("GET", "/v1/me", { token: game })).status).toBe(401);
    expect((await api("DELETE", "/v1/me", { token: game, body: { password: "correct-horse" } })).status).toBe(401);
    expect((await api("GET", "/v1/admin/users", { token: game })).status).toBe(401);
    expect((await api("GET", "/v1/friends", { token: "garbage" })).status).toBe(401);
  });
});

describe("game invites", () => {
  it("lets friends invite each other to an open world, with the launcher's game token", async () => {
    const admin = await bootstrapAdmin();
    const code = await newInvite(admin);
    expect((await joinWith(code, "pal_two")).status).toBe(201);
    const auth = await SELF.fetch("https://api.test/yggdrasil/authserver/authenticate", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.9.99.2" },
      body: JSON.stringify({ agent: { name: "Minecraft", version: 1 }, username: "pal_two", password: "correct-horse" }),
    });
    const game = ((await auth.json()) as any).accessToken as string;
    const invite = (body: object, token = admin) => api("POST", "/v1/game-invites", { token, body });

    // strangers cannot invite
    expect((await invite({ username: "pal_two", address: "edu-mold.tun.ply.gg" })).status).toBe(403);
    // become friends
    await api("POST", "/v1/friends/requests", { token: game, body: { username: "boss", over13: true } });
    const pending = (await api("GET", "/v1/friends", { token: admin })).body.incoming[0];
    await api("POST", `/v1/friends/requests/${pending.id}/accept`, { token: admin });

    // addresses are validated, nothing else is accepted
    for (const bad of ["", "javascript:alert(1)", "a b.com", "x".repeat(90) + ".com", "host:99999", "host/evil", "UPPER_case"]) {
      expect((await invite({ username: "pal_two", address: bad })).status, bad).toBe(400);
    }
    expect((await invite({ username: "nobody_x", address: "edu-mold.tun.ply.gg" })).status).toBe(404);

    expect((await invite({ username: "pal_two", address: "Edu-Mold.tun.ply.gg", world: "Mi mundo", version: "1.21.1" })).status).toBe(201);
    // a second invite replaces the first
    expect((await invite({ username: "pal_two", address: "other-name.tun.ply.gg:50374", world: "Mi mundo" })).status).toBe(201);

    const mine = await api("GET", "/v1/game-invites", { token: game });
    expect(mine.status).toBe(200);
    expect(mine.body.invites).toHaveLength(1);
    expect(mine.body.invites[0]).toMatchObject({ from: "boss", address: "other-name.tun.ply.gg:50374", world: "Mi mundo" });
    // the sender has nothing pending for themselves
    expect((await api("GET", "/v1/game-invites", { token: admin })).body.invites).toHaveLength(0);

    // someone else cannot dismiss it; the invited friend can
    const id = mine.body.invites[0].id;
    expect((await api("DELETE", `/v1/game-invites/${id + 99}`, { token: game })).status).toBe(404);
    expect((await api("DELETE", `/v1/game-invites/${id}`, { token: game })).status).toBe(200);
    expect((await api("GET", "/v1/game-invites", { token: game })).body.invites).toHaveLength(0);

    // game tokens still do not open anything outside friends and invites
    expect((await api("GET", "/v1/me", { token: game })).status).toBe(401);
  });
});
