import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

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
  await env.DB.batch(["presence_join", "friendships", "skins", "invites", "sessions", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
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
async function befriend(a: string, b: string, aName: string, bName: string) {
  await api("POST", "/v1/friends/requests", { token: a, body: { username: bName, over13: true } });
  await api("POST", "/v1/friends/requests", { token: b, body: { username: aName, over13: true } });
}

const mod = { source: "modrinth", kind: "mods", id: "AANobbMI", file: "tFw0iWAk", name: "Sodium", fileName: "sodium.jar", sha1: "a".repeat(40), modId: "sodium" };
const manifest = { name: "Pack", mcVersion: "1.21.1", loader: "fabric", loaderVersion: "0.16.0", modpack: null, mods: [mod] };
const offer = { address: "Edu-Mold.tun.ply.gg", manifest };
const host = (token: string, join?: unknown, status = "online") => api("PUT", "/v1/presence", { token, body: { status, activity: "Jugando Pack", join } });

describe("joining a friend", () => {
  it("shows the offer to friends only, and withdraws it", async () => {
    const ana = await user("ana", true);
    const beto = await user("beto");
    const eve = await user("eve");
    await befriend(ana, beto, "ana", "beto");
    await api("POST", "/v1/friends/requests", { token: eve, body: { username: "ana", over13: true } });

    expect((await host(ana, { ...offer, manifest: { ...manifest, extra: "dropped" } })).status).toBe(200);
    const list = await api("GET", "/v1/friends", { token: beto });
    expect(list.body.friends[0]).toMatchObject({ username: "ana", joinable: true, activity: "Jugando Pack" });
    // the list stays small and says nothing about where or with what
    expect(JSON.stringify(list.body)).not.toContain("ply.gg");

    const got = await api("GET", "/v1/friends/Ana/join", { token: beto });
    expect(got.status).toBe(200);
    expect(got.body.address).toBe("edu-mold.tun.ply.gg");
    expect(got.body.manifest).toEqual(manifest);

    // a pending request is not friendship, and strangers get nothing either
    expect((await api("GET", "/v1/friends/ana/join", { token: eve })).body.error.code).toBe("not_friends");
    expect((await api("GET", "/v1/friends/ana/join")).status).toBe(401);
    expect((await api("GET", "/v1/friends/nadie/join", { token: beto })).status).toBe(404);

    // invisible hosts and stale offers are not offered
    await host(ana, offer, "invisible");
    expect((await api("GET", "/v1/friends/ana/join", { token: beto })).body.error.code).toBe("not_hosting");
    await host(ana, offer);
    await env.DB.prepare("UPDATE presence_join SET updated_at = updated_at - 1000").run();
    expect((await api("GET", "/v1/friends/ana/join", { token: beto })).body.error.code).toBe("not_hosting");

    // a heartbeat without an offer (also what an older launcher sends) takes it back
    await host(ana, offer);
    expect((await host(ana)).status).toBe(200);
    expect((await api("GET", "/v1/friends/ana/join", { token: beto })).body.error.code).toBe("not_hosting");
    expect((await api("GET", "/v1/friends", { token: beto })).body.friends[0]).toMatchObject({ joinable: false, online: true });
  });

  it("checks size and shape before storing anything", async () => {
    const ana = await user("ana", true);
    const bad: unknown[] = [
      "yes",
      { address: "--demo", manifest },
      { address: "host:99999", manifest },
      { ...offer, manifest: { ...manifest, loader: "liteloader" } },
      { ...offer, manifest: { ...manifest, mcVersion: "1.21 --demo" } },
      { ...offer, manifest: { ...manifest, mods: "x" } },
      { ...offer, manifest: { ...manifest, mods: [{ ...mod, source: "http" }] } },
      { ...offer, manifest: { ...manifest, mods: [{ ...mod, fileName: "../evil.jar" }] } },
      { ...offer, manifest: { ...manifest, mods: [{ ...mod, sha1: "nope" }] } },
      { ...offer, manifest: { ...manifest, mods: Array(601).fill({ ...mod, sha1: null, modId: null }) } },
      { ...offer, manifest: { ...manifest, modpack: { source: "local", id: "1", file: "2", name: "P" } } },
    ];
    for (const join of bad) {
      expect((await host(ana, join)).status, JSON.stringify(join).slice(0, 120)).toBe(400);
    }
    expect((await host(ana, { ...offer, pad: "x".repeat(200_001) })).status).toBe(413);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM presence_join").first<{ n: number }>())?.n).toBe(0);
    // a full-size pack with a file the host added by hand fits
    const big = Array.from({ length: 600 }, (_, i) => ({ ...mod, name: `Mod ${i}`, fileName: `mod-${i}.jar` }));
    big[0] = { ...mod, source: "local", id: "", file: "" };
    expect((await host(ana, { ...offer, manifest: { ...manifest, mods: big } })).status).toBe(200);
  });
});
