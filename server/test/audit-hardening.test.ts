import { SELF, createScheduledController, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { scrub } from "../src/reportscrub";
import { purgeExpired } from "../src/housekeeping";
import { now, secretEquals, type Env } from "../src/util";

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

describe("report scrubber on hostile input", () => {
  const fast = (text: string) => {
    const t0 = performance.now();
    scrub(text);
    return performance.now() - t0;
  };

  it("stays fast on a long dotted run (tunnel rule) and still hides real tunnels", () => {
    expect(fast("a.".repeat(32_000))).toBeLessThan(100);
    expect(fast(`${"a.".repeat(32_000)}trycloudflare.com`)).toBeLessThan(100);
    expect(scrub("join calm-fox-12.trycloudflare.com now")).toBe("join [tunnel] now");
    expect(scrub("at my-world.ngrok-free.app:25565")).toBe("at [tunnel]:25565");
    expect(scrub("x.y.duckdns.org")).toBe("[tunnel]");
    expect(scrub("https://evil.example.org/x")).toBe("https://[host]/x");
    expect(scrub("https://libraries.minecraft.net/x")).toBe("https://libraries.minecraft.net/x");
  });

  it("stays fast on every other pathological shape", () => {
    const shapes = [
      "token ".repeat(10_000),
      `token${" ".repeat(60_000)}`,
      "a:".repeat(30_000),
      "1:".repeat(30_000),
      "1.".repeat(30_000),
      "-".repeat(60_000),
      "a-".repeat(30_000),
      "@".repeat(60_000),
      "a@".repeat(30_000),
      "C:\\Users\\".repeat(5_000),
      "/home/".repeat(10_000),
      "/".repeat(60_000),
      "\\\\wsl$\\".repeat(8_000),
      "eyJaaaaa.".repeat(7_000),
      "Bearer ".repeat(9_000),
      `${"0123456789abcdef".repeat(3_800)}g`,
      "http://".repeat(9_000),
      "a".repeat(60_000),
    ];
    for (const text of shapes) expect(fast(text), text.slice(0, 16)).toBeLessThan(150);
  });
});

describe("daily cleanup isolation and chunking", () => {
  it("still purges expired rows when another cleanup task throws", async () => {
    await env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES ('old', ?, 1)").bind(now() - 90000).run();
    await env.DB.prepare("ALTER TABLE reports RENAME TO reports_off").run();
    try {
      await expect(worker.scheduled(createScheduledController({ cron: "17 4 * * *" }), env as unknown as Env)).rejects.toThrow();
    } finally {
      await env.DB.prepare("ALTER TABLE reports_off RENAME TO reports").run();
    }
    expect(await rateRows()).toBe(0);
  });

  it("empties a backlog bigger than one chunk", async () => {
    const t = now();
    await env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000) INSERT INTO rate_limits (key, window_start, count) SELECT 'k' || i, ?, 1 FROM n").bind(t - 90000).run();
    await env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES ('live', ?, 1)").bind(t).run();
    await purgeExpired(env as unknown as Env);
    expect(await rateRows()).toBe(1);
  });
});

describe("response headers", () => {
  it("marks JSON as nosniff and no-store", async () => {
    const r = await call("GET", "/v1/health");
    expect(r.res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.res.headers.get("cache-control")).toBe("no-store");
  });

  it("adds HSTS and a strict referrer policy to Worker responses", async () => {
    const r = await call("GET", "/v1/health");
    expect(r.res.headers.get("strict-transport-security")).toContain("max-age=");
    expect(r.res.headers.get("referrer-policy")).toBe("no-referrer");
  });
});

describe("migration 0019", () => {
  it("created the indexes", async () => {
    const rows = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('messages_created','users_last_seen','game_invites_expires','reactions_message')").all()).results;
    expect(rows).toHaveLength(4);
  });
});

describe("request body and secret helpers", () => {
  it("refuses an oversized body without needing it all", async () => {
    const r = await SELF.fetch("https://hard.test/v1/login", { method: "POST", headers: { "cf-connecting-ip": freshIp(), "content-type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(100_000) }) });
    expect(r.status).toBe(413);
  });

  it("compares secrets by value and rejects non-strings", async () => {
    expect(await secretEquals("abc", "abc")).toBe(true);
    expect(await secretEquals("abd", "abc")).toBe(false);
    expect(await secretEquals("abcd", "abc")).toBe(false);
    expect(await secretEquals(undefined, "abc")).toBe(false);
    expect(await secretEquals(123, "123")).toBe(false);
  });
});
