import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POLLS_PER_MINUTE, RING_SECONDS, STALE_SECONDS } from "../src/calls";

let ip = 0;
async function api(method: string, path: string, o: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}` };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: BodyInit | undefined;
  if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
  const res = await SELF.fetch(`https://api.test${path}`, { method, headers, body });
  return { status: res.status, body: (await res.json()) as any };
}

beforeEach(async () => {
  await env.DB.batch(["calls", "friendships", "invites", "sessions", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

let admin = "";
async function user(name: string, first = false): Promise<string> {
  let invite = "setup-secret-123";
  if (!first) invite = (await api("POST", "/v1/admin/invites", { token: admin, body: { days: 7 } })).body.codes[0];
  const r = await api("POST", "/v1/register", { body: { username: name, password: "correct-horse", invite, over13: true } });
  expect(r.status).toBe(201);
  if (first) admin = r.body.token;
  await api("PUT", "/v1/presence", { token: r.body.token, body: { status: "online" } });
  return r.body.token;
}
async function befriend(a: string, b: string, bName: string, aName: string) {
  await api("POST", "/v1/friends/requests", { token: a, body: { username: bName, over13: true } });
  await api("POST", "/v1/friends/requests", { token: b, body: { username: aName, over13: true } });
}
const call = (token: string, username: string) => api("POST", "/v1/calls", { token, body: { username, over13: true } });
const state = async (token: string, after = 0) => (await api("GET", `/v1/calls?after=${after}`, { token })).body;
const act = (token: string, what: string, body: unknown) => api("POST", `/v1/calls/${what}`, { token, body });
const age = (column: "seen_at" | "rang_at", seconds: number, name: string) =>
  env.DB.prepare(`UPDATE call_members SET ${column} = ${column} - ? WHERE user_id = (SELECT id FROM users WHERE username = ?)`).bind(seconds, name).run();
const rows = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

async function pair() {
  const ana = await user("ana", true);
  const beto = await user("beto");
  await befriend(ana, beto, "beto", "ana");
  return { ana, beto };
}

afterEach(() => vi.useRealTimers());

describe("voice calls", () => {
  it("rings, connects, relays one offer and one answer, and ends on hang up", async () => {
    const { ana, beto } = await pair();
    expect((await state(beto)).call).toBeNull();
    const r = await call(ana, "beto");
    expect(r.status).toBe(201);
    const id = r.body.id;
    expect((await state(beto)).call).toMatchObject({ id, state: "ringing", from: "ana", members: [{ username: "ana", state: "joined" }] });
    expect((await state(ana)).call).toMatchObject({ id, state: "joined", members: [{ username: "beto", state: "ringing" }] });
    // no signals before the other side answers
    expect((await act(ana, "signal", { id, to: "beto", kind: "offer", sdp: "v=0 a" })).body.error.code).toBe("call_ended");
    expect((await act(beto, "accept", { id })).status).toBe(200);
    expect((await act(ana, "signal", { id, to: "beto", kind: "offer", sdp: "v=0 a" })).status).toBe(201);
    expect((await act(ana, "signal", { id, to: "beto", kind: "offer", sdp: "v=0 b" })).status).toBe(201);
    const got = await state(beto);
    expect(got.signals).toEqual([expect.objectContaining({ from: "ana", kind: "offer", sdp: "v=0 b" })]);
    // acknowledging deletes it
    expect((await state(beto, got.signals[0].id)).signals).toEqual([]);
    expect(await rows("call_signals")).toBe(0);
    expect((await act(beto, "leave", { id })).status).toBe(200);
    expect((await state(ana)).call).toBeNull();
    expect([await rows("calls"), await rows("call_members"), await rows("call_signals")]).toEqual([0, 0, 0]);
  });

  it("is between online friends only and checks what it is given", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    expect((await call(ana, "beto")).body.error.code).toBe("not_friends");
    expect((await call(ana, "ana")).body.error.code).toBe("not_friends");
    expect((await call(ana, "nadie")).status).toBe(404);
    await befriend(ana, beto, "beto", "ana");
    await api("PUT", "/v1/presence", { token: beto, body: { status: "invisible" } });
    expect((await call(ana, "beto")).body.error.code).toBe("offline");
    await api("PUT", "/v1/presence", { token: beto, body: { status: "online" } });
    const id = (await call(ana, "beto")).body.id;
    await act(beto, "accept", { id });
    for (const bad of [{ kind: "offer", sdp: "hola" }, { kind: "candidate", sdp: "v=0" }, { kind: "offer", sdp: `v=0${"a".repeat(12_000)}` }]) {
      expect((await act(ana, "signal", { id, to: "beto", ...bad })).status).toBe(400);
    }
    expect((await act(ana, "accept", { id: "x" })).status).toBe(400);
    expect((await api("GET", "/v1/calls")).status).toBe(401);
  });

  it("lets a decline, a missed ring and a vanished caller end the call", async () => {
    const { ana, beto } = await pair();
    let id = (await call(ana, "beto")).body.id;
    await act(beto, "leave", { id });
    expect((await state(ana)).call).toBeNull();

    id = (await call(ana, "beto")).body.id;
    await age("rang_at", RING_SECONDS + 1, "beto");
    expect((await state(beto)).call).toBeNull();
    expect((await act(beto, "accept", { id })).body.error.code).toBe("call_ended");
    expect((await state(ana)).call).toBeNull();

    id = (await call(ana, "beto")).body.id;
    await age("seen_at", STALE_SECONDS + 1, "ana");
    expect((await state(beto)).call).toBeNull();
    expect(await rows("calls")).toBe(0);
  });

  it("holds up to four friends, all of them friends with each other, and one call per person", async () => {
    const names = ["ana", "beto", "caro", "dani", "eli"];
    const t: Record<string, string> = {};
    for (const [i, n] of names.entries()) t[n] = await user(n, i === 0);
    for (const [i, a] of names.entries()) for (const b of names.slice(i + 1)) if (!(a === "beto" && b === "eli")) await befriend(t[a]!, t[b]!, b, a);
    const id = (await call(t.ana!, "beto")).body.id;
    expect((await call(t.caro!, "ana")).body.error.code).toBe("busy");
    expect((await call(t.caro!, "beto")).body.error.code).toBe("busy");
    expect((await call(t.beto!, "caro")).body.error.code).toBe("answer_first");
    // calling back the person who is calling you answers
    expect((await call(t.beto!, "ana")).body.id).toBe(id);
    expect((await state(t.beto!)).call.state).toBe("joined");
    expect((await call(t.ana!, "eli")).body.error.code).toBe("not_all_friends");
    expect((await call(t.ana!, "caro")).status).toBe(201);
    expect((await call(t.beto!, "dani")).status).toBe(201);
    expect((await call(t.ana!, "eli")).body.error.code).toBe("not_all_friends");
    await befriend(t.beto!, t.eli!, "eli", "beto");
    expect((await call(t.ana!, "eli")).body.error.code).toBe("call_full");
    // losing a friend takes them out of the shared call
    await api("DELETE", "/v1/friends/dani", { token: t.ana! });
    expect((await state(t.dani!)).call).toBeNull();
    expect((await state(t.ana!)).call.members.map((m: any) => m.username)).toEqual(["beto", "caro"]);
  });

  it("limits how often it can be asked", async () => {
    const { ana } = await pair();
    // Limits count per 60 s window: a slow PC must not open a new one halfway through the loop.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    let last = 200;
    for (let i = 0; i <= POLLS_PER_MINUTE; i++) last = (await api("GET", "/v1/calls", { token: ana })).status;
    expect(last).toBe(429);
    for (let i = 0; i < 12; i++) await call(ana, "nadie");
    expect((await call(ana, "beto")).status).toBe(429);
  });
});
