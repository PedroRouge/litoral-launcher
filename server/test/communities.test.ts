import { env } from "cloudflare:test";
import { fetchMock } from "./fetch-mock";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS } from "../src/communities/access";
import worker from "../src/index";
import type { Env } from "../src/util";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

let ip = 0;
async function api(method: string, path: string, o: { token?: string; body?: unknown; raw?: Uint8Array; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`, ...o.headers };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: BodyInit | undefined = o.raw;
  if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
  const res = await worker.fetch(new Request(`https://api.test${path}`, { method, headers, body }), env as unknown as Env);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* a file */ }
  return { status: res.status, body: json, text };
}

beforeAll(() => { fetchMock.activate(); fetchMock.disableNetConnect(); });
afterEach(() => fetchMock.assertNoPendingInterceptors());
beforeEach(async () => {
  await env.DB.batch(["communities", "attachments", "reactions", "chat_typing", "messages", "friendships", "invites", "sessions", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  admin = "";
});

let admin = "";
async function user(name: string): Promise<string> {
  const invite = admin ? (await api("POST", "/v1/admin/invites", { token: admin, body: { days: 7 } })).body.codes[0] : "setup-secret-123";
  const r = await api("POST", "/v1/register", { body: { username: name, password: "correct-horse", invite, over13: true } });
  expect(r.status).toBe(201);
  admin ||= r.body.token;
  return r.body.token;
}
async function befriend(a: string, b: string, bName: string, aName: string) {
  await api("POST", "/v1/friends/requests", { token: a, body: { username: bName, over13: true } });
  await api("POST", "/v1/friends/requests", { token: b, body: { username: aName, over13: true } });
}

/** ana owns a community with beto in it; eve has an account and nothing to do with it. */
async function world() {
  const ana = await user("ana");
  const beto = await user("beto");
  const eve = await user("eve");
  await befriend(ana, beto, "beto", "ana");
  const made = (await api("POST", "/v1/communities", { token: ana, body: { name: "  Los   pibes " } })).body;
  expect((await api("POST", `/v1/communities/${made.id}/invites`, { token: ana, body: { username: "beto", over13: true } })).status).toBe(201);
  expect((await api("POST", `/v1/communities/${made.id}/accept`, { token: beto })).status).toBe(200);
  return { ana, beto, eve, id: made.id as number, general: made.channelId as number };
}

const say = (token: string, channel: number, text: string, replyTo?: number) => api("POST", `/v1/channels/${channel}/messages`, { token, body: { text, replyTo } });
const inbox = async (token: string) => (await api("GET", "/v1/messages/unread", { token })).body;
const count = async (t: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n;

afterEach(() => vi.useRealTimers());

describe("communities", () => {
  it("is created with a general channel, shows invitations and counts unread", async () => {
    const ana = await user("ana");
    const beto = await user("beto");
    await befriend(ana, beto, "beto", "ana");
    const made = (await api("POST", "/v1/communities", { token: ana, body: { name: "Los pibes" } })).body;
    await say(ana, made.channelId, "before beto");
    await api("POST", `/v1/communities/${made.id}/invites`, { token: ana, body: { username: "beto", over13: true } });
    expect((await inbox(beto)).invites).toEqual([{ id: made.id, name: "Los pibes", from: "ana" }]);
    // invited is not inside yet
    expect((await api("GET", `/v1/communities/${made.id}`, { token: beto })).status).toBe(404);
    expect((await api("GET", `/v1/channels/${made.channelId}/messages`, { token: beto })).status).toBe(404);
    await api("POST", `/v1/communities/${made.id}/accept`, { token: beto });
    expect((await inbox(beto)).communities).toEqual([{ id: made.id, name: "Los pibes", owner: false, muted: false, unread: 0, lastId: expect.any(Number) }]);
    await say(ana, made.channelId, "hola");
    await say(ana, made.channelId, "¿jugamos?");
    expect((await inbox(beto)).communities[0].unread).toBe(2);
    expect((await inbox(ana)).communities[0].unread).toBe(0);
    const detail = (await api("GET", `/v1/communities/${made.id}`, { token: beto })).body;
    expect(detail.channels).toEqual([{ id: made.channelId, name: "general", unread: 2 }]);
    expect(detail.members.map((m: any) => [m.username, m.owner, m.invited])).toEqual([["ana", true, false], ["beto", false, false]]);
    const page = (await api("GET", `/v1/channels/${made.channelId}/messages`, { token: beto })).body;
    expect(page.messages.map((m: any) => [m.from, m.text, m.mine])).toEqual([["ana", "before beto", false], ["ana", "hola", false], ["ana", "¿jugamos?", false]]);
    expect((await inbox(beto)).communities[0].unread).toBe(0);
    await api("PUT", `/v1/communities/${made.id}/mute`, { token: beto, body: { on: true } });
    expect((await inbox(beto)).communities[0].muted).toBe(true);
    // direct messages keep their shape for launchers that predate communities
    expect((await inbox(beto)).unread).toEqual([]);
  });

  it("answers an outsider as if nothing existed, on every route", async () => {
    const { eve, ana, id, general } = await world();
    const message = (await say(ana, general, "secreto")).body.id;
    const tries: [string, string, unknown?][] = [
      ["GET", `/v1/communities/${id}`], ["PATCH", `/v1/communities/${id}`, { name: "x" }], ["DELETE", `/v1/communities/${id}`],
      ["POST", `/v1/communities/${id}/invites`, { username: "beto" }], ["POST", `/v1/communities/${id}/accept`], ["POST", `/v1/communities/${id}/decline`],
      ["POST", `/v1/communities/${id}/leave`], ["PUT", `/v1/communities/${id}/mute`, { on: true }], ["DELETE", `/v1/communities/${id}/members/beto`],
      ["POST", `/v1/communities/${id}/channels`, { name: "x" }], ["PATCH", `/v1/channels/${general}`, { name: "x" }], ["DELETE", `/v1/channels/${general}`],
      ["GET", `/v1/channels/${general}/messages`], ["POST", `/v1/channels/${general}/messages`, { text: "hi" }],
      ["POST", `/v1/channels/${general}/reactions`, { id: message, emoji: "👍" }], ["POST", `/v1/channels/${general}/typing`, {}],
    ];
    for (const [method, path, body] of tries) {
      expect((await api(method, path, { token: eve, body })).status, `${method} ${path}`).toBe(404);
      expect((await api(method, path, { body })).status, `anonymous ${method} ${path}`).toBe(401);
    }
    expect(await count("channel_messages")).toBe(1);
    expect((await inbox(eve)).communities).toEqual([]);
  });

  it("keeps managing for the owner", async () => {
    const { beto, id, general } = await world();
    for (const [method, path, body] of [
      ["PATCH", `/v1/communities/${id}`, { name: "mío" }], ["DELETE", `/v1/communities/${id}`], ["DELETE", `/v1/communities/${id}/members/ana`],
      ["POST", `/v1/communities/${id}/channels`, { name: "x" }], ["PATCH", `/v1/channels/${general}`, { name: "x" }], ["DELETE", `/v1/channels/${general}`],
    ] as const) {
      expect((await api(method, path, { token: beto, body })).body.error.code, `${method} ${path}`).toBe("not_owner");
    }
  });

  it("never crosses channels or communities", async () => {
    const { ana, eve, general } = await world();
    const other = (await api("POST", "/v1/communities", { token: eve, body: { name: "de eve" } })).body;
    const theirs = (await say(eve, other.channelId, "mío")).body.id;
    expect((await say(ana, general, "x", theirs)).body.error.code).toBe("bad_reply");
    expect((await api("POST", `/v1/channels/${general}/reactions`, { token: ana, body: { id: theirs, emoji: "👍" } })).status).toBe(404);
    // only accepted friends can be invited
    expect((await api("POST", `/v1/communities/${other.id}/invites`, { token: eve, body: { username: "ana", over13: true } })).body.error.code).toBe("not_friends");
  });

  it("creates, renames and deletes channels, keeping one", async () => {
    const { ana, beto, id, general } = await world();
    const made = await api("POST", `/v1/communities/${id}/channels`, { token: ana, body: { name: "#Mundo Nuevo" } });
    expect(made.status).toBe(201);
    expect((await api("POST", `/v1/communities/${id}/channels`, { token: ana, body: { name: "mundo-nuevo" } })).body.error.code).toBe("name_taken");
    for (const name of ["", "a/b", "x".repeat(25), "<b>", 5]) expect((await api("POST", `/v1/communities/${id}/channels`, { token: ana, body: { name } })).status, String(name)).toBe(400);
    expect((await api("PATCH", `/v1/channels/${made.body.id}`, { token: ana, body: { name: "general" } })).body.error.code).toBe("name_taken");
    expect((await api("PATCH", `/v1/channels/${made.body.id}`, { token: ana, body: { name: "bases" } })).status).toBe(200);
    await say(beto, made.body.id, "se borra");
    expect((await api("DELETE", `/v1/channels/${made.body.id}`, { token: ana })).status).toBe(200);
    expect(await count("channel_messages")).toBe(0);
    expect((await api("DELETE", `/v1/channels/${general}`, { token: ana })).body.error.code).toBe("last_channel");
  });

  it("lets members leave and the owner expel, cutting access at once", async () => {
    const { ana, beto, eve, id, general } = await world();
    await befriend(beto, eve, "eve", "beto");
    await api("POST", `/v1/communities/${id}/invites`, { token: beto, body: { username: "eve", over13: true } });
    expect((await api("POST", `/v1/communities/${id}/leave`, { token: ana })).body.error.code).toBe("owner_cannot_leave");
    expect((await api("DELETE", `/v1/communities/${id}/members/ana`, { token: ana })).body.error.code).toBe("self");
    expect((await api("DELETE", `/v1/communities/${id}/members/beto`, { token: ana })).status).toBe(200);
    expect((await api("GET", `/v1/channels/${general}/messages`, { token: beto })).status).toBe(404);
    expect((await say(beto, general, "sigo")).status).toBe(404);
    // the invitation beto had sent goes with him
    expect((await inbox(eve)).invites).toEqual([]);
    await api("POST", `/v1/communities/${id}/invites`, { token: ana, body: { username: "beto", over13: true } });
    expect((await api("POST", `/v1/communities/${id}/decline`, { token: beto })).status).toBe(200);
    expect((await api("POST", `/v1/communities/${id}/accept`, { token: beto })).status).toBe(404);
  });

  it("stores channel files for members only and removes them with the channel", async () => {
    const { ana, beto, eve, id } = await world();
    const channel = (await api("POST", `/v1/communities/${id}/channels`, { token: ana, body: { name: "fotos" } })).body.id;
    const sb = () => fetchMock.get("https://sb.test");
    sb().intercept({ method: "POST", path: /^\/storage\/v1\/object\/chat-files\// }).reply(200, "{}");
    const headers = { "content-type": "image/png", "x-file-name": "base.png" };
    expect((await api("POST", `/v1/channels/${channel}/files`, { token: eve, raw: PNG, headers })).status).toBe(404);
    expect((await api("POST", `/v1/channels/${channel}/files`, { token: beto, raw: PNG, headers })).status).toBe(201);
    const page = (await api("GET", `/v1/channels/${channel}/messages`, { token: ana })).body;
    const file = page.messages[0].attachment.id;
    expect(page.messages[0]).toMatchObject({ from: "beto", kind: "file", attachment: { name: "base.png" } });
    sb().intercept({ method: "GET", path: /^\/storage\/v1\/object\/authenticated\/chat-files\// }).reply(200, "BYTES");
    expect((await api("GET", `/v1/files/${file}`, { token: ana })).text).toBe("BYTES");
    expect((await api("GET", `/v1/files/${file}`, { token: eve })).status).toBe(404);
    await api("DELETE", `/v1/communities/${id}/members/beto`, { token: ana });
    expect((await api("GET", `/v1/files/${file}`, { token: beto })).status).toBe(404);
    sb().intercept({ method: "DELETE", path: "/storage/v1/object/chat-files" }).reply(200, "[]");
    expect((await api("DELETE", `/v1/channels/${channel}`, { token: ana })).status).toBe(200);
    expect([await count("attachments"), await count("channel_messages")]).toEqual([0, 0]);
  });

  it("enforces the limits", async () => {
    const { ana, beto, id, general } = await world();
    for (let i = 1; i < LIMITS.owned; i++) await api("POST", "/v1/communities", { token: ana, body: { name: `c${i}` } });
    expect((await api("POST", "/v1/communities", { token: ana, body: { name: "una más" } })).body.error.code).toBe("owned_limit");
    for (let i = 1; i < LIMITS.channels; i++) await api("POST", `/v1/communities/${id}/channels`, { token: ana, body: { name: `c${i}` } });
    expect((await api("POST", `/v1/communities/${id}/channels`, { token: ana, body: { name: "extra" } })).body.error.code).toBe("channel_limit");
    for (const name of ["", " ", "x".repeat(33)]) expect((await api("PATCH", `/v1/communities/${id}`, { token: ana, body: { name } })).status).toBe(400);
    for (const text of ["", "x".repeat(501)]) expect((await say(beto, general, text)).status).toBe(400);
    let last = 0;
    // Limits count per 60 s window: a slow PC must not open a new one halfway through the loop.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    for (let i = 0; i < 62; i++) last = (await say(beto, general, `m${i}`)).status;
    expect(last).toBe(429);
  });

  it("holds the limits under parallel requests", async () => {
    const { ana, beto, eve, id, general } = await world();
    const burst = async (n: number, f: (i: number) => ReturnType<typeof api>) => (await Promise.all(Array.from({ length: n }, (_, i) => f(i)))).map((r) => r.status);
    const ok = (statuses: number[]) => statuses.filter((s) => s < 300).length;
    const n = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;

    // ana already owns one
    expect(ok(await burst(12, (i) => api("POST", "/v1/communities", { token: ana, body: { name: `c${i}` } })))).toBe(LIMITS.owned - 1);
    expect([await count("communities"), await count("channels"), await count("community_members")]).toEqual([LIMITS.owned, LIMITS.owned, LIMITS.owned + 1]);

    expect(ok(await burst(30, (i) => api("POST", `/v1/communities/${id}/channels`, { token: ana, body: { name: `c${i}` } })))).toBe(LIMITS.channels - 1);
    const { results } = await env.DB.prepare("SELECT id FROM channels WHERE community_id = ?").bind(id).all<{ id: number }>();
    expect(results.map((c) => c.id)).toContain(general);
    expect(ok(await burst(results.length, (i) => api("DELETE", `/v1/channels/${results[i]!.id}`, { token: ana })))).toBe(LIMITS.channels - 1);
    expect(await n(`SELECT COUNT(*) AS n FROM channels WHERE community_id = ${id}`)).toBe(1);

    // one seat left: of two friends invited at once, only one gets it
    await befriend(ana, eve, "eve", "ana");
    const cara = await user("cara");
    await befriend(ana, cara, "cara", "ana");
    for (let i = 2; i < LIMITS.members - 1; i++) {
      const u = await env.DB.prepare("INSERT INTO users (username, username_lower, password_hash, created_at) VALUES (?1, ?1, 'x', 0)").bind(`p${i}`).run();
      await env.DB.prepare("INSERT INTO community_members (community_id, user_id, state, invited_by, created_at) VALUES (?, ?, 'member', 0, 0)").bind(id, u.meta.last_row_id).run();
    }
    expect(ok(await burst(2, (i) => api("POST", `/v1/communities/${id}/invites`, { token: ana, body: { username: ["eve", "cara"][i], over13: true } })))).toBe(1);
    expect(await n(`SELECT COUNT(*) AS n FROM community_members WHERE community_id = ${id}`)).toBe(LIMITS.members);

    // one membership left: of several invitations accepted at once, only one goes through
    const me = await n("SELECT id AS n FROM users WHERE username = 'beto'");
    const owner = await n("SELECT id AS n FROM users WHERE username = 'p2'");
    const extra: number[] = [];
    for (let i = 0; i < LIMITS.joined + 2; i++) {
      const c = (await env.DB.prepare("INSERT INTO communities (owner_id, name, created_at) VALUES (?, 'x', 0)").bind(owner).run()).meta.last_row_id;
      const state = i < LIMITS.joined - 2 ? "member" : "invited";
      if (state === "invited") extra.push(c);
      await env.DB.prepare("INSERT INTO community_members (community_id, user_id, state, invited_by, created_at) VALUES (?, ?, ?, 0, 0)").bind(c, me, state).run();
    }
    expect(ok(await burst(extra.length, (i) => api("POST", `/v1/communities/${extra[i]}/accept`, { token: beto })))).toBe(1);
    expect(await n(`SELECT COUNT(*) AS n FROM community_members WHERE user_id = ${me} AND state = 'member'`)).toBe(LIMITS.joined);
  });

  it("shows reactions, replies and who is typing", async () => {
    const { ana, beto, general } = await world();
    const first = (await say(ana, general, "¿vamos?")).body.id;
    expect((await say(beto, general, "dale", first)).status).toBe(201);
    await api("POST", `/v1/channels/${general}/reactions`, { token: beto, body: { id: first, emoji: "👍" } });
    await api("POST", `/v1/channels/${general}/typing`, { token: beto, body: {} });
    const page = (await api("GET", `/v1/channels/${general}/messages`, { token: ana })).body;
    expect(page).toMatchObject({ typing: ["beto"], reactions: [{ messageId: first, emoji: "👍", mine: false }] });
    expect(page.messages[1].replyTo).toBe(first);
    const after = (await api("GET", `/v1/channels/${general}/messages?after=${page.messages[1].id}`, { token: ana })).body;
    expect(after.messages).toEqual([]);
  });

  it("forgets messages after 30 days and everything of a deleted account", async () => {
    const { ana, beto, general } = await world();
    await say(beto, general, "viejo");
    await env.DB.prepare("UPDATE channel_messages SET created_at = 1").run();
    await worker.scheduled({} as ScheduledController, env as unknown as Env);
    expect(await count("channel_messages")).toBe(0);
    await say(beto, general, "de beto");
    await api("DELETE", "/v1/me", { token: beto, body: { password: "correct-horse" } });
    expect([await count("channel_messages"), await count("community_members")]).toEqual([0, 1]);
    // The only admin has to hand the role over before leaving.
    await env.DB.prepare("UPDATE users SET is_admin = 1 WHERE username_lower = 'eve'").run();
    await api("DELETE", "/v1/me", { token: ana, body: { password: "correct-horse" } });
    expect([await count("communities"), await count("channels"), await count("community_members")]).toEqual([0, 0, 0]);
  });
});

describe("channel client ids", () => {
  it("posts a retry once and tells only the sender", async () => {
    const { ana, beto, general } = await world();
    const body = { text: "hola", clientId: "abcdefgh-0003" };
    const first = (await api("POST", `/v1/channels/${general}/messages`, { token: ana, body })).body.id;
    expect((await api("POST", `/v1/channels/${general}/messages`, { token: ana, body: { ...body, retry: true } })).body.id).toBe(first);
    const mine = (await api("GET", `/v1/channels/${general}/messages`, { token: ana })).body.messages;
    expect(mine.map((m: any) => m.clientId)).toEqual(["abcdefgh-0003"]);
    expect((await api("GET", `/v1/channels/${general}/messages`, { token: beto })).body.messages[0].clientId).toBeUndefined();
  });
});
