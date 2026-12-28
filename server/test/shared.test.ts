import { env } from "cloudflare:test";
import { fetchMock } from "./fetch-mock";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { safePath } from "../src/shared/manifest";
import { sha256Hex, type Env } from "../src/util";

let ip = 0;
async function api(method: string, path: string, o: { token?: string; body?: unknown; raw?: Uint8Array; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": `10.9.0.${(ip++ % 250) + 1}`, ...o.headers };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: BodyInit | undefined = o.raw;
  if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
  const res = await worker.fetch(new Request(`https://api.test${path}`, { method, headers, body }), env as unknown as Env);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* bytes */ }
  return { status: res.status, body: json, text };
}

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  const sb = fetchMock.get("https://sb.test");
  sb.intercept({ method: "POST", path: /^\/storage\/v1\/object\/shared-worlds\// }).reply(200, "{}").persist();
  sb.intercept({ method: "GET", path: /^\/storage\/v1\/object\/authenticated\/shared-worlds\// }).reply(200, "bytes").persist();
  sb.intercept({ method: "DELETE", path: "/storage/v1/object/shared-worlds" }).reply(200, "{}").persist();
});

let admin = "";
beforeEach(async () => {
  await env.DB.batch(["shared_chunks", "shared_members", "shared_servers", "shared_egress", "messages", "friendships", "invites", "sessions", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  admin = "";
});

async function user(name: string): Promise<string> {
  const invite = admin ? (await api("POST", "/v1/admin/invites", { token: admin, body: { days: 7 } })).body.codes[0] : "setup-secret-123";
  const r = await api("POST", "/v1/register", { body: { username: name, password: "correct-horse", invite, over13: true } });
  admin ||= r.body.token;
  return r.body.token;
}
const befriend = async (a: string, b: string, an: string, bn: string) => {
  await api("POST", "/v1/friends/requests", { token: a, body: { username: bn, over13: true } });
  await api("POST", "/v1/friends/requests", { token: b, body: { username: an, over13: true } });
};
const count = async (): Promise<number> => (await env.DB.prepare("SELECT COUNT(*) AS n FROM shared_chunks").first<{ n: number }>())!.n;

async function world() {
  const ana = await user("ana");
  const beto = await user("beto");
  const eve = await user("eve");
  await befriend(ana, beto, "ana", "beto");
  const id: string = (await api("POST", "/v1/shared", { token: ana, body: { name: "ATM", mcVersion: "1.21.1", loader: "neoforge", loaderVersion: "21.1.1" } })).body.id;
  expect((await api("POST", `/v1/shared/${id}/members`, { token: ana, body: { username: "beto", card: true, over13: true } })).status).toBe(201);
  const lock = async (token: string) => api("POST", `/v1/shared/${id}/lock`, { token });
  return { ana, beto, eve, id, lock };
}
const chunk = async (text: string) => {
  const bytes = new TextEncoder().encode(text);
  return { bytes, hash: await sha256Hex(bytes) };
};
const manifestOf = (...chunks: { hash: string; bytes: Uint8Array }[]) => ({ files: chunks.map((c, i) => ({ p: `world/region/r.${i}.0.mca`, s: 10, c: [[c.hash, c.bytes.length]] })), mods: [] });
const put = (token: string, id: string, lockToken: string, c: { hash: string; bytes: Uint8Array }) => api("PUT", `/v1/shared/${id}/chunks/${c.hash}`, { token, raw: c.bytes, headers: { "x-lock-token": lockToken } });

describe("paths", () => {
  it("refuses anything that could leave the server folder or carries secrets", () => {
    for (const p of ["world/level.dat", "config/a b.toml", "server.properties", "mods/x.jar"]) expect(safePath(p), p).toBe(true);
    for (const p of ["../x", "world/../../x", "/etc/passwd", "C:/x", "world\\x", "logs/latest.log", "banned-ips.json", "usercache.json", "run.bat", "world/CON", "world/a.", "libraries/x.jar", ""]) expect(safePath(p), p).toBe(false);
  });
});

describe("shared servers", () => {
  it("only lets linked friends in", async () => {
    const { eve, beto, id } = await world();
    for (const [method, path] of [["GET", "manifest"], ["POST", "lock"], ["GET", `chunks/${"a".repeat(64)}`]] as const) {
      expect((await api(method, `/v1/shared/${id}/${path}`, { token: eve })).status, path).toBe(404);
    }
    expect((await api("DELETE", `/v1/shared/${id}`, { token: beto })).status).toBe(403);
    expect((await api("POST", `/v1/shared/${id}/members`, { token: beto, body: { username: "eve", over13: true } })).status).toBe(403);
    expect((await api("GET", "/v1/shared", { token: eve })).body.items).toEqual([]);
  });

  it("shows the invitation as text to old launchers and as a card to new ones", async () => {
    const { beto, id } = await world();
    const m = (await api("GET", "/v1/messages?with=ana", { token: beto })).body.messages[0];
    expect(m.kind).toBe("text");
    expect(m.text).toContain("ATM");
    expect(m.server.id).toBe(id);
  });

  it("lets one PC at a time run it, and takes the lock back after it expires", async () => {
    const { ana, beto, id, lock } = await world();
    const mine = (await lock(ana)).body.token;
    const busy = await lock(beto);
    expect(busy.status).toBe(409);
    expect(busy.body.error.message).toContain("ana");
    await env.DB.prepare("UPDATE shared_servers SET lock_until = 1").run();
    expect((await lock(beto)).status).toBe(200);
    expect((await api("PUT", `/v1/shared/${id}/lock`, { token: ana, body: { token: mine } })).status).toBe(409);
    expect((await api("POST", `/v1/shared/${id}/commit`, { token: ana, body: { token: mine, base: 0, manifest: manifestOf() } })).status).toBe(409);
  });

  it("keeps files only until the friend confirms, and uploads only what they lack", async () => {
    const { ana, beto, id, lock } = await world();
    const [a, b, c] = [await chunk("aaaa"), await chunk("bbbbb"), await chunk("cccccc")];
    let token = (await lock(ana)).body.token;
    let plan = await api("POST", `/v1/shared/${id}/plan`, { token: ana, body: { token, manifest: manifestOf(a, b) } });
    expect(plan.body.missing.sort()).toEqual([a.hash, b.hash].sort());
    // Publishing before the files are up is refused.
    expect((await api("POST", `/v1/shared/${id}/commit`, { token: ana, body: { token, base: 0, manifest: manifestOf(a, b) } })).status).toBe(409);
    expect((await put(ana, id, token, { hash: a.hash, bytes: b.bytes })).status).toBe(400);
    await put(ana, id, token, a);
    await put(ana, id, token, b);
    expect((await api("POST", `/v1/shared/${id}/commit`, { token: ana, body: { token, base: 0, manifest: manifestOf(a, b) } })).body.version).toBe(1);
    await api("DELETE", `/v1/shared/${id}/lock`, { token: ana, body: { token } });
    // Nothing is deleted until the friend says it arrived.
    expect(await count()).toBe(2);
    expect((await api("GET", `/v1/shared/${id}/chunks/${a.hash}`, { token: beto })).text).toBe("bytes");
    expect(await count()).toBe(2);
    await api("POST", `/v1/shared/${id}/have`, { token: beto, body: { version: 1, chunks: [a.hash, b.hash] } });
    expect(await count()).toBe(0);
    expect((await api("GET", `/v1/shared/${id}/chunks/${a.hash}`, { token: beto })).status).toBe(410);

    token = (await lock(beto)).body.token;
    plan = await api("POST", `/v1/shared/${id}/plan`, { token: beto, body: { token, manifest: manifestOf(a, c) } });
    expect(plan.body.missing).toEqual([c.hash]);
    await put(beto, id, token, c);
    expect((await api("POST", `/v1/shared/${id}/commit`, { token: beto, body: { token, base: 0, manifest: manifestOf(a, c) } })).status).toBe(409);
    expect((await api("POST", `/v1/shared/${id}/commit`, { token: beto, body: { token, base: 1, manifest: manifestOf(a, c) } })).body.version).toBe(2);
    expect(await count()).toBe(1);
  });

  it("replaces undelivered pieces with the newer version and lets the holder send them again", async () => {
    const { ana, id, lock } = await world();
    const [a, b] = [await chunk("old-piece"), await chunk("new-piece!")];
    const token = (await lock(ana)).body.token;
    const publish = async (base: number, c: typeof a) => {
      await put(ana, id, token, c);
      return api("POST", `/v1/shared/${id}/commit`, { token: ana, body: { token, base, manifest: manifestOf(c) } });
    };
    await publish(0, a);
    await publish(1, b);
    expect(await count()).toBe(1);
    await env.DB.prepare("DELETE FROM shared_chunks").run();
    const list = (await api("GET", "/v1/shared", { token: ana })).body.items[0];
    expect(list.members.find((x: { username: string }) => x.username === "beto").state).toBe("expired");
    expect((await api("POST", `/v1/shared/${id}/plan`, { token: ana, body: { token, manifest: manifestOf(b) } })).body.missing).toEqual([b.hash]);
    // Same content: sending it again does not make a new version.
    expect((await publish(2, b)).body.version).toBe(2);
  });

  it("stops waiting for a friend the owner removed, and refuses them", async () => {
    const { ana, beto, id, lock } = await world();
    const a = await chunk("zzz");
    const token = (await lock(ana)).body.token;
    await put(ana, id, token, a);
    await api("POST", `/v1/shared/${id}/commit`, { token: ana, body: { token, base: 0, manifest: manifestOf(a) } });
    expect((await api("DELETE", `/v1/shared/${id}/members/beto`, { token: ana })).status).toBe(200);
    expect(await count()).toBe(0);
    expect((await api("GET", `/v1/shared/${id}/manifest`, { token: beto })).status).toBe(404);
  });

  it("refuses bad paths and a full space", async () => {
    const { ana, id, lock } = await world();
    const token = (await lock(ana)).body.token;
    const a = await chunk("a");
    const evil = { files: [{ p: "../evil", s: 1, c: [[a.hash, 1]] }], mods: [] };
    expect((await api("POST", `/v1/shared/${id}/plan`, { token: ana, body: { token, manifest: evil } })).status).toBe(400);
    await env.DB.prepare("INSERT INTO shared_chunks VALUES ('other', 'x', ?, unixepoch(), 1)").bind(500 * 1024 * 1024).run();
    const full = await api("POST", `/v1/shared/${id}/plan`, { token: ana, body: { token, manifest: manifestOf(a) } });
    expect(full.status).toBe(507);
    expect(full.body.error.code).toBe("storage_full");
  });

  it("does not let parallel uploads pass the space limit", async () => {
    const { ana, id, lock } = await world();
    const token = (await lock(ana)).body.token;
    const [a, b] = [await chunk("12345"), await chunk("67890")];
    // Room for only one of them.
    await env.DB.prepare("INSERT INTO shared_chunks VALUES ('other', 'x', ?, unixepoch(), 1)").bind(500 * 1024 * 1024 - 7).run();
    const results = await Promise.all([put(ana, id, token, a), put(ana, id, token, b)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 507]);
    expect(await count()).toBe(2);
  });

  it("limits each account and everybody together per month", async () => {
    const { ana, beto, id, lock } = await world();
    const token = (await lock(ana)).body.token;
    const a = await chunk("12345");
    await put(ana, id, token, a);
    const get = (who: string) => api("GET", `/v1/shared/${id}/chunks/${a.hash}`, { token: who });
    const month = new Date().toISOString().slice(0, 7);
    const me = (await env.DB.prepare("SELECT id FROM users WHERE username = 'beto'").first<{ id: number }>())!.id;
    await env.DB.prepare("INSERT INTO shared_egress VALUES (?, ?, ?)").bind(month, me, 1024 * 1024 * 1024 - 7).run();
    const results = await Promise.all([get(beto), get(beto)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
    expect((await get(ana)).status).toBe(200);
    await env.DB.prepare("INSERT INTO shared_egress VALUES (?, -1, ?)").bind(month, 3 * 1024 * 1024 * 1024).run();
    expect((await get(ana)).status).toBe(429);
  });
});
