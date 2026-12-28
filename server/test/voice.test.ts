import { env } from "cloudflare:test";
import { fetchMock } from "./fetch-mock";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { TOKEN_SECONDS } from "../src/livekit";
import type { Env } from "../src/util";
import { MESH_MAX, STALE_SECONDS } from "../src/voice/rooms";

const LIVEKIT = { LIVEKIT_URL: "wss://lk.test", LIVEKIT_API_KEY: "APItest", LIVEKIT_API_SECRET: "test-secret-0123456789" };
let relay = true;
let ip = 0;

async function api(method: string, path: string, o: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": `10.8.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}` };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: BodyInit | undefined;
  if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
  const res = await worker.fetch(new Request(`https://api.test${path}`, { method, headers, body }), { ...(env as unknown as Env), ...(relay ? LIVEKIT : {}) });
  return { status: res.status, body: (await res.json()) as any };
}

/** Who the relay was told to disconnect, as `room identity`. */
let evicted: string[] = [];
beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://lk.test")
    .intercept({ method: "POST", path: "/twirp/livekit.RoomService/RemoveParticipant" })
    .reply(200, (req) => {
      const body = JSON.parse(String(req.body));
      evicted.push(`${body.room} ${body.identity}`);
      return "{}";
    })
    .persist();
});

let admin = "";
beforeEach(async () => {
  evicted = [];
  relay = true;
  admin = "";
  await env.DB.batch(["communities", "calls", "friendships", "invites", "sessions", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

async function user(name: string): Promise<string> {
  const invite = admin ? (await api("POST", "/v1/admin/invites", { token: admin, body: { days: 7 } })).body.codes[0] : "setup-secret-123";
  const r = await api("POST", "/v1/register", { body: { username: name, password: "correct-horse", invite, over13: true } });
  expect(r.status).toBe(201);
  admin ||= r.body.token;
  await api("PUT", "/v1/presence", { token: r.body.token, body: { status: "online" } });
  return r.body.token;
}
async function befriend(a: string, b: string, bName: string, aName: string) {
  await api("POST", "/v1/friends/requests", { token: a, body: { username: bName, over13: true } });
  await api("POST", "/v1/friends/requests", { token: b, body: { username: aName, over13: true } });
}

/** ana owns a community with beto in it; eve is nobody there. */
async function world() {
  const ana = await user("ana");
  const beto = await user("beto");
  const eve = await user("eve");
  await befriend(ana, beto, "beto", "ana");
  const id = (await api("POST", "/v1/communities", { token: ana, body: { name: "Pibes" } })).body.id as number;
  await api("POST", `/v1/communities/${id}/invites`, { token: ana, body: { username: "beto", over13: true } });
  await api("POST", `/v1/communities/${id}/accept`, { token: beto });
  const voice = (await api("GET", `/v1/communities/${id}`, { token: ana })).body.voice[0].id as number;
  return { ana, beto, eve, id, voice };
}

const join = (token: string, ch: number, capable = true) => api("POST", `/v1/voice/${ch}/join`, { token, body: capable ? { relay: true } : {} });
const state = async (token: string, ch: number) => (await api("GET", `/v1/voice/${ch}?after=0`, { token })).body;
const claims = (jwt: string) => JSON.parse(atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));

describe("voice channels", () => {
  it("only the owner creates, renames and deletes; outsiders see nothing", async () => {
    const { ana, beto, eve, id, voice } = await world();
    expect((await api("POST", `/v1/communities/${id}/voice`, { token: beto, body: { name: "mina" } })).body.error.code).toBe("not_owner");
    const made = await api("POST", `/v1/communities/${id}/voice`, { token: ana, body: { name: "La Mina" } });
    expect(made.status).toBe(201);
    expect((await api("PATCH", `/v1/voice/${made.body.id}`, { token: beto, body: { name: "x" } })).body.error.code).toBe("not_owner");
    expect((await api("PATCH", `/v1/voice/${made.body.id}`, { token: ana, body: { name: "general" } })).body.error.code).toBe("name_taken");
    expect((await api("DELETE", `/v1/voice/${made.body.id}`, { token: beto })).status).toBe(403);
    expect((await api("DELETE", `/v1/voice/${made.body.id}`, { token: ana })).status).toBe(200);
    expect((await join(eve, voice)).body.error.code).toBe("channel_gone");
    expect((await state(eve, voice)).call).toBeNull();
    for (const action of ["escalate", "token"]) expect((await api("POST", `/v1/voice/${voice}/${action}`, { token: eve })).status).toBe(404);
  });

  it("joins without ringing, shows who is in, relays signals and frees hung presence", async () => {
    const { ana, beto, id, voice } = await world();
    expect((await join(ana, voice)).status).toBe(201);
    expect((await join(beto, voice)).status).toBe(201);
    expect((await state(ana, voice)).call.members.map((m: any) => m.username)).toEqual(["beto"]);
    expect((await api("POST", `/v1/voice/${voice}/signal`, { token: ana, body: { to: "beto", kind: "offer", sdp: "v=0 x" } })).status).toBe(201);
    expect((await state(beto, voice)).signals[0]).toMatchObject({ from: "ana", kind: "offer" });
    expect((await api("GET", `/v1/communities/${id}`, { token: beto })).body.voice[0].members).toHaveLength(2);
    await env.DB.prepare("UPDATE voice_members SET seen_at = seen_at - ? WHERE user_id = (SELECT id FROM users WHERE username = 'beto')").bind(STALE_SECONDS + 1).run();
    expect((await api("GET", `/v1/communities/${id}`, { token: ana })).body.voice[0].members.map((m: any) => m.username)).toEqual(["ana"]);
    expect((await state(beto, voice)).call).toBeNull();
  });

  it("keeps one clock per channel: from the first one in until it empties", async () => {
    const { ana, beto, id, voice } = await world();
    const clock = async () => (await api("GET", `/v1/communities/${id}`, { token: ana })).body.voice[0].seconds as number | null;
    const age = (s: number) => env.DB.prepare("UPDATE voice_channels SET active_since = active_since - ?").bind(s).run();
    expect(await clock()).toBeNull();
    await join(ana, voice);
    await age(100);
    await join(beto, voice);
    expect(await clock()).toBeGreaterThanOrEqual(100);
    await api("POST", `/v1/voice/${voice}/leave`, { token: ana });
    expect(await clock()).toBeGreaterThanOrEqual(100);
    const poll = await state(beto, voice);
    expect(poll.now - poll.call.joinedAt).toBeGreaterThanOrEqual(100);
    await api("POST", `/v1/voice/${voice}/leave`, { token: beto });
    expect(await clock()).toBeNull();
    await join(beto, voice);
    expect(await clock()).toBeLessThan(10);
    // Hung presence does not keep the clock running.
    await age(500);
    await env.DB.prepare("UPDATE voice_members SET seen_at = seen_at - ?").bind(STALE_SECONDS + 1).run();
    expect(await clock()).toBeNull();
    await join(ana, voice);
    expect(await clock()).toBeLessThan(10);
  });

  it("an expelled member is out and the relay room changes", async () => {
    const { ana, beto, id, voice } = await world();
    await join(ana, voice);
    await join(beto, voice);
    expect((await api("POST", `/v1/voice/${voice}/token`, { token: beto })).body.error.code).toBe("relay_not_needed");
    expect((await api("POST", `/v1/voice/${voice}/escalate`, { token: ana })).body).toEqual({ sfu: true });
    const before = claims((await api("POST", `/v1/voice/${voice}/token`, { token: beto })).body.token);
    expect(before).toMatchObject({ sub: "beto", iss: "APItest", video: { room: `voice-${voice}-0`, roomJoin: true, canPublishSources: ["microphone"] } });
    expect(before.exp - before.nbf).toBeLessThanOrEqual(TOKEN_SECONDS + 10);
    expect((await api("DELETE", `/v1/communities/${id}/members/beto`, { token: ana })).status).toBe(200);
    expect(evicted).toContain(`voice-${voice}-0 beto`);
    expect((await state(beto, voice)).call).toBeNull();
    expect((await api("POST", `/v1/voice/${voice}/token`, { token: beto })).status).toBe(404);
    expect((await state(ana, voice)).call).toMatchObject({ epoch: 1, sfu: true, members: [] });
  });

  it("goes to the relay above the mesh size, and stays direct without one", async () => {
    const { ana, id, voice } = await world();
    const names = Array.from({ length: MESH_MAX }, (_, i) => `p${i}_x`);
    const others: string[] = [];
    for (const n of names) {
      const t = await user(n);
      await env.DB.prepare("INSERT INTO community_members (community_id, user_id, state, invited_by, created_at) SELECT ?, id, 'member', id, 0 FROM users WHERE username = ?").bind(id, n).run();
      others.push(t);
    }
    relay = false;
    await join(ana, voice);
    for (const t of others.slice(0, MESH_MAX - 1)) expect((await join(t, voice)).status).toBe(201);
    expect((await join(others[MESH_MAX - 1]!, voice)).body.error.code).toBe("room_full");
    expect((await api("POST", `/v1/voice/${voice}/escalate`, { token: ana })).body).toEqual({ sfu: false });
    expect((await state(ana, voice)).call.sfu).toBe(false);
    relay = true;
    expect((await join(others[MESH_MAX - 1]!, voice)).status).toBe(201);
    expect((await state(ana, voice)).call.sfu).toBe(true);
  });

  it("escalates a friend call and signs its pass only for those in it", async () => {
    const { ana, beto, eve } = await world();
    const id = (await api("POST", "/v1/calls", { token: ana, body: { username: "beto", relay: true, over13: true } })).body.id;
    expect((await api("POST", "/v1/calls/escalate", { token: beto, body: { id } })).status).toBe(404);
    await api("POST", "/v1/calls/accept", { token: beto, body: { id, relay: true } });
    expect((await api("POST", "/v1/calls/escalate", { token: eve, body: { id } })).status).toBe(404);
    expect((await api("POST", "/v1/calls/escalate", { token: beto, body: { id } })).body).toEqual({ sfu: true });
    expect((await api("GET", "/v1/calls?after=0", { token: ana })).body.call.sfu).toBe(true);
    expect((await api("POST", "/v1/calls/token", { token: ana, body: { id } })).body.url).toBe("wss://lk.test");
    expect((await api("POST", "/v1/calls/token", { token: eve, body: { id } })).status).toBe(404);
  });

  it("puts out of the relay whoever leaves, goes silent, or was already gone when expelled", async () => {
    const { ana, beto, id, voice } = await world();
    await join(ana, voice);
    await join(beto, voice);
    await api("POST", `/v1/voice/${voice}/escalate`, { token: ana });
    await api("POST", `/v1/voice/${voice}/leave`, { token: beto });
    expect(evicted).toEqual([`voice-${voice}-0 beto`]);
    await env.DB.prepare("UPDATE voice_members SET seen_at = 0").run();
    await worker.scheduled({ cron: "*/5 * * * *" } as ScheduledController, { ...(env as unknown as Env), ...LIVEKIT });
    expect(evicted).toContain(`voice-${voice}-0 ana`);
    evicted = [];
    await api("DELETE", `/v1/communities/${id}/members/beto`, { token: ana });
    expect(evicted).toEqual([`voice-${voice}-0 beto`]);
    expect((await env.DB.prepare("SELECT epoch FROM voice_channels WHERE id = ?").bind(voice).first<{ epoch: number }>())!.epoch).toBe(1);
    expect((await join(beto, voice)).body.error.code).toBe("channel_gone");
  });

  it("moves to the relay only when every launcher can follow", async () => {
    const { ana, beto, voice } = await world();
    await join(ana, voice);
    await join(beto, voice, false);
    expect((await api("POST", `/v1/voice/${voice}/escalate`, { token: ana })).body).toEqual({ sfu: false, outdated: true });
    await api("POST", `/v1/voice/${voice}/leave`, { token: beto });
    expect((await api("POST", `/v1/voice/${voice}/escalate`, { token: ana })).body).toEqual({ sfu: true });
    expect((await join(beto, voice, false)).body.error.code).toBe("update_required");

    const call = (await api("POST", "/v1/calls", { token: ana, body: { username: "beto", relay: true, over13: true } })).body.id;
    await api("POST", "/v1/calls/accept", { token: beto, body: { id: call } });
    expect((await api("POST", "/v1/calls/escalate", { token: ana, body: { id: call } })).body).toEqual({ sfu: false, outdated: true });
    await api("POST", "/v1/calls/leave", { token: beto, body: { id: call } });
  });

  it("refuses an old launcher answering a relayed call, and evicts on hang up", async () => {
    const { ana, beto } = await world();
    const id = (await api("POST", "/v1/calls", { token: ana, body: { username: "beto", relay: true, over13: true } })).body.id;
    await env.DB.prepare("UPDATE calls SET sfu = 1").run();
    expect((await api("POST", "/v1/calls/accept", { token: beto, body: { id } })).body.error.code).toBe("update_required");
    expect((await api("POST", "/v1/calls/accept", { token: beto, body: { id, relay: true } })).status).toBe(200);
    await api("POST", "/v1/calls/leave", { token: beto, body: { id } });
    expect(evicted.map((e) => e.split(" ")[1])).toEqual(expect.arrayContaining(["ana", "beto"]));
  });
});
