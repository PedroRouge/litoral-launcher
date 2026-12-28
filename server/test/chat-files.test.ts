import { env } from "cloudflare:test";
import { fetchMock } from "./fetch-mock";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { detectType, safeName } from "../src/chat/filetypes";
import { authHeaders } from "../src/chat/storage";
import worker from "../src/index";
import type { Env } from "../src/util";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const SB = "https://sb.test";

let ip = 0;
interface Opts { token?: string; body?: unknown; raw?: Uint8Array; headers?: Record<string, string>; env?: Partial<Env> }
async function api(method: string, path: string, o: Opts = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": `10.8.0.${(ip++ % 250) + 1}`, ...o.headers };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: BodyInit | undefined = o.raw;
  if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
  const res = await worker.fetch(new Request(`https://api.test${path}`, { method, headers, body }), { ...env, ...o.env } as Env);
  const bytes = new Uint8Array(await res.arrayBuffer());
  let json: any = null;
  try { json = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* a file, not JSON */ }
  return { status: res.status, body: json, bytes, headers: res.headers };
}

beforeAll(() => { fetchMock.activate(); fetchMock.disableNetConnect(); });
afterEach(() => fetchMock.assertNoPendingInterceptors());
beforeEach(async () => {
  await env.DB.batch(["attachments", "reactions", "chat_typing", "messages", "friendships", "invites", "sessions", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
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
async function pair() {
  const ana = await user("ana");
  const beto = await user("beto");
  await api("POST", "/v1/friends/requests", { token: ana, body: { username: "beto", over13: true } });
  await api("POST", "/v1/friends/requests", { token: beto, body: { username: "ana", over13: true } });
  return { ana, beto };
}
const storage = () => fetchMock.get(SB);
const expectUpload = () => storage().intercept({ method: "POST", path: /^\/storage\/v1\/object\/chat-files\// }).reply(200, "{}");
const send = (token: string, o: Partial<Opts> = {}, query = "with=beto") =>
  api("POST", `/v1/messages/files?${query}`, { token, raw: PNG, headers: { "content-type": "image/png", "x-file-name": encodeURIComponent("foto ñ.png") }, ...o });

describe("file rules", () => {
  it("accepts only listed types whose bytes agree", () => {
    expect(detectType("image/png", PNG).mime).toBe("image/png");
    expect(detectType("audio/webm;codecs=opus", new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])).mime).toBe("audio/webm");
    for (const [mime, bytes] of [["image/jpeg", PNG], ["image/svg+xml", PNG], ["text/html", PNG], ["application/x-msdownload", PNG], ["text/plain", new Uint8Array([65, 0])]] as const) {
      expect(() => detectType(mime, bytes), mime).toThrow();
    }
  });

  it("makes names harmless", () => {
    const png = detectType("image/png", PNG);
    const txt = detectType("text/plain", new TextEncoder().encode("hi"));
    expect(safeName("..\\..\\windows/evil.png", png)).toBe("evil.png");
    expect(safeName("virus.exe", txt)).toBe("virus.exe.txt");
    expect(safeName("a\u202Egnp.txt", txt)).toBe("agnp.txt");
    expect(safeName("CON", txt)).toBe("_CON.txt");
    expect(safeName("", png)).toBe("file.png");
    expect(safeName("x".repeat(300) + ".jpg", png).length).toBeLessThanOrEqual(80);
  });

  it("sends new and legacy keys the way Supabase expects", () => {
    expect(authHeaders("sb_secret_abc")).toEqual({ apikey: "sb_secret_abc" });
    expect(authHeaders("eyJhbGciOi.x.y")).toEqual({ apikey: "eyJhbGciOi.x.y", authorization: "Bearer eyJhbGciOi.x.y" });
  });
});

describe("chat files", () => {
  it("stores a file, shows it in the conversation and serves it only to the two of them", async () => {
    const { ana, beto } = await pair();
    const eve = await user("eve");
    let sent: Record<string, string> = {};
    storage().intercept({ method: "POST", path: /^\/storage\/v1\/object\/chat-files\// }).reply(200, (o) => { sent = o.headers as Record<string, string>; return "{}"; });
    expect((await send(ana, { headers: { "content-type": "image/png", "x-file-name": encodeURIComponent("foto ñ.png"), "x-caption": encodeURIComponent("mirá") } })).status).toBe(201);
    expect(sent.apikey).toBe("sb_secret_test");
    expect(sent.authorization).toBeUndefined();

    const c = await api("GET", "/v1/messages?with=ana&v=2", { token: beto });
    const m = c.body.messages[0];
    expect(c.body.files).toBe(true);
    expect(m).toMatchObject({ kind: "file", caption: "mirá", text: "mirá", attachment: { name: "foto ñ.png", mime: "image/png", size: PNG.length } });

    storage().intercept({ method: "GET", path: /^\/storage\/v1\/object\/authenticated\/chat-files\// }).reply(200, "BYTES");
    const got = await api("GET", `/v1/files/${m.attachment.id}`, { token: beto });
    expect([got.status, new TextDecoder().decode(got.bytes), got.headers.get("content-type")]).toEqual([200, "BYTES", "image/png"]);
    expect((await api("GET", `/v1/files/${m.attachment.id}`, { token: eve })).status).toBe(404);
    expect((await api("GET", `/v1/files/${m.attachment.id}`)).status).toBe(401);
    await api("DELETE", "/v1/friends/ana", { token: beto });
    expect((await api("GET", `/v1/files/${m.attachment.id}`, { token: beto })).status).toBe(403);
  });

  it("sends the legacy JWT key also as a bearer token", async () => {
    const { ana } = await pair();
    let sent: Record<string, string> = {};
    storage().intercept({ method: "POST", path: /chat-files/ }).reply(200, (o) => { sent = o.headers as Record<string, string>; return "{}"; });
    expect((await send(ana, { env: { SUPABASE_SERVICE_KEY: "eyJh.b.c" } })).status).toBe(201);
    expect([sent.apikey, sent.authorization]).toEqual(["eyJh.b.c", "Bearer eyJh.b.c"]);
  });

  it("creates the private bucket the first time", async () => {
    const { ana } = await pair();
    let bucket: any;
    storage().intercept({ method: "POST", path: /object\/chat-files/ }).reply(404, '{"message":"Bucket not found"}');
    storage().intercept({ method: "POST", path: "/storage/v1/bucket" }).reply(200, (o) => { bucket = JSON.parse(String(o.body)); return "{}"; });
    expectUpload();
    expect((await send(ana)).status).toBe(201);
    expect(bucket).toMatchObject({ id: "chat-files", public: false, file_size_limit: 10 * 1024 * 1024 });
  });

  it("keeps text chat working without the key and says files are not available", async () => {
    const { ana } = await pair();
    const off = { SUPABASE_SERVICE_KEY: "" };
    expect((await send(ana, { env: off })).body.error.code).toBe("files_unavailable");
    expect((await api("POST", "/v1/messages", { token: ana, body: { username: "beto", text: "hola", over13: true }, env: off })).status).toBe(201);
    expect((await api("GET", "/v1/messages?with=beto&v=2", { token: ana, env: off })).body.files).toBe(false);
  });

  it("refuses big, empty, mislabelled and over-quota uploads without touching storage", async () => {
    const { ana } = await pair();
    expect((await send(ana, { raw: new Uint8Array(10 * 1024 * 1024 + 1) })).status).toBe(413);
    expect((await send(ana, { raw: new Uint8Array() })).status).toBe(400);
    expect((await send(ana, { raw: new TextEncoder().encode("MZ exe") })).body.error.code).toBe("bad_type");
    const me = await env.DB.prepare("SELECT id FROM users WHERE username = 'ana'").first<{ id: number }>();
    await env.DB.prepare("INSERT INTO attachments (owner_id, peer_id, path, name, mime, size, created_at) VALUES (?, ?, 'p', 'n', 'image/png', ?, 9999999999)").bind(me!.id, me!.id, 200 * 1024 * 1024).run();
    expect((await send(ana)).body.error.code).toBe("quota_exceeded");
  });

  it("reports a storage outage and leaves no message behind", async () => {
    const { ana, beto } = await pair();
    storage().intercept({ method: "POST", path: /chat-files/ }).reply(503, "down").times(2);
    expect((await send(ana)).body.error.code).toBe("storage_failed");
    expect((await api("GET", "/v1/messages?with=ana", { token: beto })).body.messages).toEqual([]);
  });

  it("removes files after 30 days, and keeps them for a later run if storage fails", async () => {
    const { ana } = await pair();
    expectUpload();
    await send(ana);
    const count = async (t: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n;
    await worker.scheduled({} as ScheduledController, env as unknown as Env);
    expect(await count("attachments")).toBe(1);
    await env.DB.prepare("UPDATE attachments SET created_at = 1").run();
    storage().intercept({ method: "DELETE", path: "/storage/v1/object/chat-files" }).reply(500, "no").times(2);
    await expect(worker.scheduled({} as ScheduledController, env as unknown as Env)).rejects.toThrow();
    expect(await count("attachments")).toBe(1);
    storage().intercept({ method: "DELETE", path: "/storage/v1/object/chat-files" }).reply(200, "[]");
    await worker.scheduled({} as ScheduledController, env as unknown as Env);
    expect([await count("attachments"), await count("messages")]).toEqual([0, 0]);
  });

  it("deletes a leaving account's files", async () => {
    const { beto } = await pair();
    expectUpload();
    await send(beto, {}, "with=ana");
    storage().intercept({ method: "DELETE", path: "/storage/v1/object/chat-files" }).reply(200, "[]");
    expect((await api("DELETE", "/v1/me", { token: beto, body: { password: "correct-horse" } })).status).toBe(200);
  });
});

describe("replies, reactions and typing", () => {
  it("quotes only messages of the same conversation and toggles reactions", async () => {
    const { ana, beto } = await pair();
    const first = (await api("POST", "/v1/messages", { token: ana, body: { username: "beto", text: "¿jugamos?", over13: true } })).body.id;
    expect((await api("POST", "/v1/messages", { token: beto, body: { username: "ana", text: "dale", replyTo: first, over13: true } })).status).toBe(201);
    expect((await api("POST", "/v1/messages", { token: beto, body: { username: "ana", text: "x", replyTo: 999999, over13: true } })).body.error.code).toBe("bad_reply");
    const react = (token: string, username: string, emoji: string, on = true, id = first) => api("POST", "/v1/messages/reactions", { token, body: { username, id, emoji, on, over13: true } });
    expect((await react(beto, "ana", "👍")).status).toBe(200);
    expect((await react(beto, "ana", "👍")).status).toBe(200);
    expect((await react(ana, "beto", "❤️")).status).toBe(200);
    for (const bad of ["hola", "👍👍", "<b>", ""]) expect((await react(beto, "ana", bad)).status, bad).toBe(400);
    expect((await react(beto, "ana", "👍", true, 999999)).status).toBe(404);
    let c = await api("GET", "/v1/messages?with=beto&v=2", { token: ana });
    expect(c.body.messages[1].replyTo).toBe(first);
    expect(c.body.reactions).toEqual([{ messageId: first, emoji: "👍", mine: false }, { messageId: first, emoji: "❤️", mine: true }]);
    await react(beto, "ana", "👍", false);
    c = await api("GET", `/v1/messages?with=beto&v=2&after=999999`, { token: ana });
    expect(c.body.reactions.map((r: any) => r.emoji)).toEqual(["❤️"]);
  });

  it("shows typing to the friend until the message arrives, and old launchers get the old shape", async () => {
    const { ana, beto } = await pair();
    expect((await api("POST", "/v1/messages/typing", { token: beto, body: { username: "ana", over13: true } })).status).toBe(200);
    expect((await api("GET", "/v1/messages?with=beto&v=2", { token: ana })).body.typing).toBe(true);
    expect((await api("GET", "/v1/messages?with=ana&v=2", { token: beto })).body.typing).toBe(false);
    await api("POST", "/v1/messages", { token: beto, body: { username: "ana", text: "ya", over13: true } });
    expect((await api("GET", "/v1/messages?with=beto&v=2", { token: ana })).body.typing).toBe(false);
    expect(Object.keys((await api("GET", "/v1/messages?with=beto", { token: ana })).body)).toEqual(["messages"]);
  });
});

describe("a retried upload", () => {
  it("answers with the first message and stores nothing again", async () => {
    const { ana } = await pair();
    // A single storage interceptor: a second upload would have nowhere to go.
    expectUpload();
    const first = await send(ana, {}, "with=beto&clientId=abcdefgh-0002");
    const again = await send(ana, {}, "with=beto&clientId=abcdefgh-0002&retry=1");
    expect([first.status, again.status, again.body.id]).toEqual([201, 201, first.body.id]);
    expect((await api("GET", "/v1/messages?with=beto", { token: ana })).body.messages).toHaveLength(1);
  });
});
