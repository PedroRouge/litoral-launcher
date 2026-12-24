import { env } from "cloudflare:test";
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";

let n = 0;
async function mkInvite(): Promise<string> {
  const code = `RELAY${String(n++).padStart(6, "0")}`;
  await env.DB.prepare("INSERT INTO invites (code, created_by, created_at, expires_at) VALUES (?, 0, 1, 9999999999)").bind(code).run();
  return code;
}

async function call(method: string, path: string, token: string | null, e: Record<string, unknown>) {
  const headers: Record<string, string> = { "cf-connecting-ip": `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://api.test${path}`, { method, headers }), { ...env, ...e } as typeof env);
  return { status: res.status, body: (await res.json()) as any };
}

async function signup(name: string): Promise<{ token: string; id: number }> {
  const res = await worker.fetch(
    new Request("https://api.test/v1/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": `10.8.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` },
      body: JSON.stringify({ username: name, password: "correct-horse", invite: await mkInvite(), over13: true }),
    }),
    env,
  );
  const b = (await res.json()) as any;
  return { token: b.token, id: b.user.id };
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_limits"),
    env.DB.prepare("INSERT OR IGNORE INTO users (username, username_lower, password_hash, created_at, is_admin) VALUES ('seedadmin2', 'seedadmin2', 'x', 1, 1)"),
  ]);
});

describe("relay ticket", () => {
  it("is off until the relay is configured", async () => {
    const u = await signup("relayoff");
    const r = await call("POST", "/v1/relay/ticket", u.token, {});
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("relay_unavailable");
  });

  it("needs a signed-in account", async () => {
    const r = await call("POST", "/v1/relay/ticket", null, { RELAY_SECRET: "s3cret", RELAY_ADDR: "relay.test:7835" });
    expect(r.status).toBe(401);
  });

  it("issues a short-lived ticket the relay can verify offline, and never leaks the secret", async () => {
    const u = await signup("relayon");
    const r = await call("POST", "/v1/relay/ticket", u.token, { RELAY_SECRET: "s3cret", RELAY_ADDR: "relay.test:7835" });
    expect(r.status).toBe(200);
    expect(r.body.relay).toBe("relay.test:7835");
    const [v, uid, exp, sig] = (r.body.ticket as string).split(".");
    expect(v).toBe("v1");
    expect(Number(uid)).toBe(u.id);
    expect(Number(exp)).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(Number(exp) - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(120);
    expect(sig).toBe(createHmac("sha256", "s3cret").update(`v1.${uid}.${exp}`).digest("hex"));
    expect(JSON.stringify(r.body)).not.toContain("s3cret");
  });
});
