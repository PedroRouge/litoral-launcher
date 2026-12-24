import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let ip = 0;
async function api(method: string, path: string, o: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": `10.7.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}` };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: BodyInit | undefined;
  if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
  const res = await SELF.fetch(`https://api.test${path}`, { method, headers, body });
  return { status: res.status, body: (await res.json()) as any };
}

beforeEach(async () => {
  await env.DB.batch(["messages", "game_invites", "friendships", "skins", "invites", "sessions", "ygg_tokens", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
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
async function befriend(a: string, b: string, bName: string, aName: string) {
  await api("POST", "/v1/friends/requests", { token: a, body: { username: bName, over13: true } });
  await api("POST", "/v1/friends/requests", { token: b, body: { username: aName, over13: true } });
}

afterEach(() => vi.useRealTimers());

describe("friend chat", () => {
  it("lets friends talk, in order, and tracks what was read", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    await befriend(ana, beto, "beto", "ana");
    expect((await api("POST", "/v1/messages", { token: ana, body: { username: "beto", text: "  hola!  ", over13: true } })).status).toBe(201);
    expect((await api("POST", "/v1/messages", { token: ana, body: { username: "beto", text: "¿jugamos?", over13: true } })).status).toBe(201);
    const u = await api("GET", "/v1/messages/unread", { token: beto });
    expect(u.body.unread).toEqual([expect.objectContaining({ username: "ana", count: 2 })]);
    const c = await api("GET", "/v1/messages?with=ana", { token: beto });
    expect(c.body.messages.map((m: any) => [m.text, m.mine])).toEqual([["hola!", false], ["¿jugamos?", false]]);
    // reading cleared the badge; the sender sees her own messages as hers
    expect((await api("GET", "/v1/messages/unread", { token: beto })).body.unread).toEqual([]);
    const mine = await api("GET", "/v1/messages?with=beto", { token: ana });
    expect(mine.body.messages.every((m: any) => m.mine)).toBe(true);
    // only what is new after a given id
    const last = c.body.messages[1].id;
    await api("POST", "/v1/messages", { token: beto, body: { username: "ana", text: "dale", over13: true } });
    const more = await api("GET", `/v1/messages?with=ana&after=${last}`, { token: beto });
    expect(more.body.messages.map((m: any) => m.text)).toEqual(["dale"]);
  });

  it("is for friends only and checks what it is given", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    expect((await api("POST", "/v1/messages", { token: ana, body: { username: "beto", text: "hi", over13: true } })).body.error.code).toBe("not_friends");
    expect((await api("GET", "/v1/messages?with=beto", { token: ana })).status).toBe(403);
    await befriend(ana, beto, "beto", "ana");
    for (const text of ["", "   ", "x".repeat(501), 5]) {
      expect((await api("POST", "/v1/messages", { token: ana, body: { username: "beto", text, over13: true } })).status, String(text).slice(0, 5)).toBe(400);
    }
    expect((await api("POST", "/v1/messages", { token: ana, body: { username: "nadie", text: "hi", over13: true } })).status).toBe(404);
    expect((await api("POST", "/v1/messages", { body: { username: "beto", text: "hi", over13: true } })).status).toBe(401);
  });

  it("shares an instance as a small recipe and refuses junk", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    await befriend(ana, beto, "beto", "ana");
    const instance = {
      name: "Mi pack", mcVersion: "1.21.1", loader: "fabric", loaderVersion: "0.16.0",
      mods: [{ source: "curseforge", id: 306612, file: 5000001, name: "Fabric API" }, { source: "modrinth", id: "AANobbMI", file: "tFw0iWAk", name: "Sodium", kind: "mods" }],
    };
    expect((await api("POST", "/v1/messages", { token: ana, body: { username: "beto", instance, over13: true } })).status).toBe(201);
    const c = await api("GET", "/v1/messages?with=ana", { token: beto });
    expect(c.body.messages[0].kind).toBe("instance");
    expect(c.body.messages[0].instance).toMatchObject({ name: "Mi pack", loader: "fabric" });
    expect(c.body.messages[0].instance.mods.map((m: any) => m.id)).toEqual(["306612", "AANobbMI"]);
    const bad = [
      { ...instance, loader: "evil" },
      { ...instance, mcVersion: "1.21; rm -rf" },
      { ...instance, mods: [{ source: "http://x", id: "1", file: "1", name: "x" }] },
      { ...instance, mods: [{ source: "modrinth", id: "../x", file: "1", name: "x" }] },
      { ...instance, mods: Array.from({ length: 301 }, () => ({ source: "curseforge", id: "1", file: "1", name: "m" })) },
    ];
    for (const b of bad) expect((await api("POST", "/v1/messages", { token: ana, body: { username: "beto", instance: b, over13: true } })).status).toBe(400);
  });

  it("limits how fast one account can send", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    await befriend(ana, beto, "beto", "ana");
    // Limits count per 60 s window: a slow PC must not open a new one halfway through the loop.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    let last = 0;
    for (let i = 0; i < 62; i++) last = (await api("POST", "/v1/messages", { token: ana, body: { username: "beto", text: `m${i}` } })).status;
    expect(last).toBe(429);
  });
});

describe("client ids", () => {
  it("echoes the id only to the sender and posts a retry once", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    await befriend(ana, beto, "beto", "ana");
    const body = { username: "beto", text: "hola", clientId: "abcdefgh-0001" };
    const first = (await api("POST", "/v1/messages", { token: ana, body })).body.id;
    expect((await api("POST", "/v1/messages", { token: ana, body: { ...body, retry: true } })).body.id).toBe(first);
    const mine = (await api("GET", "/v1/messages?with=beto", { token: ana })).body.messages;
    expect(mine.map((m: any) => [m.id, m.clientId])).toEqual([[first, "abcdefgh-0001"]]);
    expect((await api("GET", "/v1/messages?with=ana", { token: beto })).body.messages[0].clientId).toBeUndefined();
  });
});
