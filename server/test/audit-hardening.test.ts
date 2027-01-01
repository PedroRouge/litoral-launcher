import { SELF, createScheduledController, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { scrub } from "../src/reportscrub";
import { now, type Env } from "../src/util";

let ip = 0;
const freshIp = () => `10.9.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`;

async function call(method: string, path: string, body?: unknown) {
  const res = await SELF.fetch(`https://hard.test${path}`, {
    method,
    headers: { "cf-connecting-ip": freshIp(), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { res, status: res.status, body: text ? JSON.parse(text) : null };
}

const rateRows = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_limits").first<{ n: number }>())!.n;
const counter = async (key: string) => (await env.DB.prepare("SELECT count FROM rate_limits WHERE key = ?").bind(key).first<{ count: number }>())?.count ?? 0;

beforeEach(async () => {
  await env.DB.batch(["ygg_tokens", "sessions", "invites", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

describe("daily purge of dead rows", () => {
  it("drops expired counters, sessions and game tokens and keeps the live ones", async () => {
    const t = now();
    await env.DB.prepare("INSERT INTO users (id, username, username_lower, password_hash, created_at, uuid) VALUES (1, 'Ana', 'ana', 'x', 1, 'u1')").run();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES ('old', ?, 1), ('live', ?, 1)").bind(t - 90000, t - 30),
      env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('s-old', 1, 1, ?), ('s-live', 1, 1, ?)").bind(t - 10, t + 1000),
      env.DB.prepare("INSERT INTO ygg_tokens (token_hash, client_token, user_id, created_at, expires_at) VALUES ('y-old', 'c', 1, 1, ?), ('y-live', 'c', 1, 1, ?)").bind(t - 10, t + 1000),
    ]);
    await worker.scheduled(createScheduledController({ cron: "17 4 * * *" }), env as unknown as Env);
    const keys = async (sql: string) => (await env.DB.prepare(sql).all<{ k: string }>()).results.map((r) => r.k);
    expect(await keys("SELECT key AS k FROM rate_limits")).toEqual(["live"]);
    expect(await keys("SELECT token_hash AS k FROM sessions")).toEqual(["s-live"]);
    expect(await keys("SELECT token_hash AS k FROM ygg_tokens")).toEqual(["y-live"]);
  });

  it("does not purge on the 5-minute run", async () => {
    await env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES ('old', ?, 1)").bind(now() - 90000).run();
    await worker.scheduled(createScheduledController({ cron: "*/5 * * * *" }), env as unknown as Env);
    expect(await rateRows()).toBe(1);
  });
});

describe("game login keys", () => {
  it("does not store a rate-limit row for a name that cannot exist", async () => {
    const r = await call("POST", "/yggdrasil/authserver/authenticate", { username: "x".repeat(5000), password: "whatever-1", agent: { name: "Minecraft", version: 1 } });
    expect(r.status).toBe(403);
    const odd = await call("POST", "/yggdrasil/authserver/authenticate", { username: "a b!", password: "whatever-1" });
    expect(odd.status).toBe(403);
    expect(await rateRows()).toBe(0);
  });
});

describe("register ceiling", () => {
  const good = (name: string) => ({ username: name, password: "correct-horse", invite: "setup-secret-123", over13: true });

  it("is not used up by malformed requests", async () => {
    for (let i = 0; i < 8; i++) expect((await call("POST", "/v1/register", { username: "!", password: "x" })).status).toBe(400);
    expect(await counter("register:all")).toBe(0);
  });

  it("counts only accounts that were created", async () => {
    expect((await call("POST", "/v1/register", good("root"))).status).toBe(201);
    expect(await counter("register:all")).toBe(1);
    // Right shape, wrong code: refused, not counted.
    expect((await call("POST", "/v1/register", { ...good("bob_x"), invite: "nope" })).status).toBe(403);
    expect(await counter("register:all")).toBe(1);
  });
});

describe("report scrubber", () => {
  it("still removes mail addresses", () => {
    expect(scrub("contact ana.lopez+x@mail.example.com now")).toBe("contact [mail] now");
    expect(scrub("a@b.co")).toBe("[mail]");
  });

  it("stays fast on long text with no mail address", () => {
    const text = "a".repeat(60_000);
    const t0 = performance.now();
    scrub(text);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it("stays fast when a long run ends in an @", () => {
    const text = `${"a".repeat(60_000)}@`;
    const t0 = performance.now();
    scrub(text);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe("response headers", () => {
  it("marks JSON as nosniff and no-store", async () => {
    const r = await call("GET", "/v1/health");
    expect(r.res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("migration 0019", () => {
  it("created the indexes", async () => {
    const rows = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('messages_created','users_last_seen','game_invites_expires','reactions_message')").all()).results;
    expect(rows).toHaveLength(4);
  });
});
