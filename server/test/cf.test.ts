import { SELF, env } from "cloudflare:test";
import worker from "../src/index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let n = 0;
const ipHeader = () => ({ "cf-connecting-ip": `10.7.${Math.floor(n / 250)}.${(n++ % 250) + 1}` });

beforeEach(async () => {
  await env.DB.batch(["ygg_tokens", "sessions", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});
afterEach(() => vi.unstubAllGlobals());

async function signedInToken(): Promise<string> {
  // the first account needs the setup code; the proxy only cares that the token is valid
  const r = await SELF.fetch("https://api.test/v1/register", {
    method: "POST",
    headers: { "content-type": "application/json", ...ipHeader() },
    body: JSON.stringify({ username: "friend", password: "correct-horse", invite: "setup-secret-123", over13: true }),
  });
  return ((await r.json()) as any).token;
}

async function viaProxy(method: string, path: string, token: string | null, withKey = true, body?: unknown) {
  const headers: Record<string, string> = { ...ipHeader() };
  if (token) headers["x-api-key"] = token;
  if (body !== undefined) headers["content-type"] = "application/json";
  const req = new Request(`https://api.test/cf/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await worker.fetch(req, { ...env, CURSEFORGE_API_KEY: withKey ? "server-secret-key" : undefined });
  return { status: res.status, text: await res.text(), res };
}

describe("CurseForge proxy", () => {
  it("forwards a search with the server key and never leaks it back", async () => {
    const token = await signedInToken();
    const seen: { url: string; key: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), key: new Headers(init.headers).get("x-api-key") });
      return new Response(JSON.stringify({ data: [{ id: 1 }] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const r = await viaProxy("GET", "/mods/search?gameId=432&searchFilter=jei", token);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text).data[0].id).toBe(1);
    expect(seen).toEqual([{ url: "https://api.curseforge.com/v1/mods/search?gameId=432&searchFilter=jei", key: "server-secret-key" }]);
    expect(r.text).not.toContain("server-secret-key");
    expect([...r.res.headers.values()].join(" ")).not.toContain("server-secret-key");
  });

  it("forwards the bulk POST bodies", async () => {
    const token = await signedInToken();
    let got = "";
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => { got = String(init.body); return new Response("{\"data\":[]}", { status: 200 }); });
    const r = await viaProxy("POST", "/mods", token, true, { modIds: [1, 2] });
    expect(r.status).toBe(200);
    expect(JSON.parse(got)).toEqual({ modIds: [1, 2] });
  });

  it("serves people with no account or an unknown token, limited per address", async () => {
    vi.stubGlobal("fetch", async () => new Response("{\"data\":[]}", { status: 200 }));
    expect((await viaProxy("GET", "/mods/search", null)).status).toBe(200);
    expect((await viaProxy("GET", "/mods/search", "anonymous")).status).toBe(200);
    const ip = "198.51.100.7";
    await env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 300)").bind(`cf:ip:${ip}`, Math.floor(Date.now() / 1000)).run();
    const req = new Request("https://api.test/cf/v1/mods/search", { headers: { "cf-connecting-ip": ip } });
    const res = await worker.fetch(req, { ...env, CURSEFORGE_API_KEY: "server-secret-key" });
    expect(res.status).toBe(429);
  });

  it("only forwards the calls the launcher makes", async () => {
    const token = await signedInToken();
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    for (const [m, p] of [["GET", "/users/me"], ["GET", "/mods/1/../../games"], ["DELETE", "/mods/1"], ["GET", "/fingerprints"], ["POST", "/games/432"]] as const) {
      expect((await viaProxy(m, p, token)).status, `${m} ${p}`).toBe(404);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("says so when the server has no key, and hides a rejected server key", async () => {
    const token = await signedInToken();
    const none = await viaProxy("GET", "/mods/search", token, false);
    expect(none.status).toBe(503);
    expect(JSON.parse(none.text).error.code).toBe("cf_unavailable");
    vi.stubGlobal("fetch", async () => new Response("forbidden", { status: 403 }));
    const bad = await viaProxy("GET", "/mods/search", token);
    expect(bad.status).toBe(503);
    expect(bad.text).not.toContain("forbidden");
  });

  it("passes CurseForge errors such as 404 and 429 through", async () => {
    const token = await signedInToken();
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 429, headers: { "retry-after": "2" } }));
    const r = await viaProxy("GET", "/mods/42", token);
    expect(r.status).toBe(429);
    expect(r.res.headers.get("retry-after")).toBe("2");
  });
});

describe("signup ceiling", () => {
  it("stops a flood spread over many addresses", async () => {
    await env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES ('register:all', ?, 60)").bind(Math.floor(Date.now() / 1000)).run();
    const req = new Request("https://api.test/v1/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
      body: JSON.stringify({ username: "late", password: "correct-horse", over13: true }),
    });
    const res = await worker.fetch(req, { ...env, OPEN_REGISTRATION: "true" });
    expect(res.status).toBe(429);
  });
});

describe("download", () => {
  const dl = (fetchImpl: (u: string, i?: RequestInit) => Promise<Response>) => {
    vi.stubGlobal("fetch", fetchImpl);
    return worker.fetch(new Request("https://api.test/download", { redirect: "manual" }), env);
  };
  const SETUP = "https://github.com/PedroRouge/litoral-launcher/releases/latest/download/Litoral-Launcher-Setup.exe";

  it("redirects to the stable-named setup when the release has one", async () => {
    const res = await dl(async () => new Response(null, { status: 200 }));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(SETUP);
  });

  it("falls back to the installer named in latest.json for older releases", async () => {
    const exe = "https://github.com/PedroRouge/litoral-launcher/releases/download/v0.1.4/Litoral-Launcher_0.1.4_x64-setup.exe";
    const res = await dl(async (u, i) => (i?.method === "HEAD" ? new Response(null, { status: 404 }) : new Response(JSON.stringify({ platforms: { "windows-x86_64": { url: exe } } }))));
    expect(res.headers.get("location")).toBe(exe);
  });

  it("never redirects to a foreign host and ends on the release page if nothing works", async () => {
    const res = await dl(async (u, i) => (i?.method === "HEAD" ? new Response(null, { status: 404 }) : new Response(JSON.stringify({ platforms: { "windows-x86_64": { url: "https://evil.example/x.exe" } } }))));
    expect(res.headers.get("location")).toBe("https://github.com/PedroRouge/litoral-launcher/releases/latest");
  });
});
