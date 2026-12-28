import { SELF, createScheduledController, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { ipHash } from "../src/reports";
import { keepTail, scrub } from "../src/reportscrub";
import { resetSettingsCache } from "../src/settings";
import { sha256Hex, type Env } from "../src/util";

let ip = 0;
const SALT = "test-report-salt-0123456789"; // the same value as in vitest.config.ts
const freshIp = () => `10.8.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`;

async function call(method: string, path: string, o: { token?: string; body?: unknown; raw?: string; ip?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": o.ip ?? freshIp(), ...o.headers };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: string | undefined;
  if (o.raw !== undefined) body = o.raw;
  else if (o.body !== undefined) body = JSON.stringify(o.body);
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await SELF.fetch(`https://api.test${path}`, { method, headers, body });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, body: parsed, text };
}

const valid = (over: Record<string, unknown> = {}) => ({
  schema: 1,
  consent: true,
  launcherVersion: "0.1.38",
  os: "linux",
  osVersion: "6.8.0",
  arch: "x86_64",
  distro: "ubuntu 22.04",
  session: "wayland",
  pkg: "appimage",
  lang: "es",
  kind: "rust",
  reason: "rust_no_vulkan",
  exitCode: 4,
  mcVersion: "1.21.4",
  clientTag: "rust-client-v0.2.16-litoral.2",
  gpu: "AMD Radeon RX 6600",
  comment: "No abre",
  sections: [
    { name: "system", text: "launcher 0.1.38\nlinux" },
    { name: "game_log", text: "[12:34:56] [main/INFO]: Starting\nnet.minecraft.client.Main\nlibvulkan.so.1: cannot open shared object file" },
  ],
  ...over,
});

const send = (over: Record<string, unknown> = {}, o: { ip?: string; headers?: Record<string, string>; token?: string } = {}) => call("POST", "/v1/reports", { body: valid(over), ...o });
const count = async (where = "1=1") => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM reports WHERE ${where}`).first<{ n: number }>())!.n;
const limitRows = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_limits").first<{ n: number }>())!.n;
const now = () => Math.floor(Date.now() / 1000);

/** A report straight into the table, as it would be after some time. */
async function plant(o: { createdAt?: number; ipHash?: string | null; code?: string; reason?: string | null; os?: string; status?: string; version?: string } = {}) {
  const code = o.code ?? `LR-${Math.random().toString(36).slice(2, 10).toUpperCase().replace(/[ILOU01]/g, "2").padEnd(8, "3").slice(0, 8)}`;
  await env.DB.prepare(
    "INSERT INTO reports (code, erase_hash, created_at, ip_hash, launcher_version, os, lang, kind, reason, body, body_bytes, status) VALUES (?, 'x', ?, ?, ?, ?, 'es', 'rust', ?, 'body', 4, ?)",
  )
    .bind(code, o.createdAt ?? now(), o.ipHash === undefined ? "abcdabcdabcdabcd" : o.ipHash, o.version ?? "0.1.38", o.os ?? "linux", o.reason === undefined ? "rust_crashed" : o.reason, o.status ?? "new")
    .run();
  return code;
}

beforeEach(async () => {
  resetSettingsCache();
  await env.DB.batch(["settings", "admin_audit", "reports", "invites", "sessions", "users", "rate_limits"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});

describe("POST /v1/reports", () => {
  it("accepts a report, answers with a code and an erase key, and stores only hashes of both the key and the IP", async () => {
    const ipAddr = "203.0.113.77";
    const r = await send({}, { ip: ipAddr });
    expect(r.status).toBe(201);
    expect(r.body.code).toMatch(/^LR-[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(r.body.eraseKey).toMatch(/^[0-9A-HJKMNP-TV-Z]{20}$/);
    expect(r.body.retentionDays).toBe(30);
    const row = (await env.DB.prepare("SELECT * FROM reports").first<Record<string, any>>())!;
    expect(row.erase_hash).toBe(await sha256Hex(r.body.eraseKey));
    expect(JSON.stringify(row)).not.toContain(r.body.eraseKey);
    expect(row.ip_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(row)).not.toContain(ipAddr);
    expect(row.ip_hash).toBe(await ipHash(SALT, ipAddr, row.created_at));
    expect([row.os, row.kind, row.reason, row.exit_code, row.distro, row.session, row.pkg, row.lang, row.status]).toEqual(["linux", "rust", "rust_no_vulkan", 4, "ubuntu 22.04", "wayland", "appimage", "es", "new"]);
    expect(row.body).toContain("=== system ===");
    expect(row.body).toContain("=== game_log ===");
    expect(row.body).toContain("[12:34:56]");
    expect(row.body).toContain("net.minecraft.client.Main");
    expect(row.body_bytes).toBe(new TextEncoder().encode(row.body).length);
  });

  it("is anonymous: an Authorization header is neither needed nor read, and nothing links an account", async () => {
    const r = await send({}, { token: "not-a-real-token" });
    expect(r.status).toBe(201);
    const columns = (await env.DB.prepare("PRAGMA table_info(reports)").all<{ name: string }>()).results.map((c) => c.name);
    expect(columns.filter((c) => /user|account|name|email/.test(c))).toEqual([]);
  });

  it("allows a report with only the optional fields left out", async () => {
    const r = await call("POST", "/v1/reports", { body: { schema: 1, consent: true, launcherVersion: "0.1.38-beta.1", os: "windows", arch: "x86_64", lang: "en", kind: "launcher", sections: [{ name: "system", text: "ok" }] } });
    expect(r.status).toBe(201);
    const row = (await env.DB.prepare("SELECT * FROM reports").first<Record<string, any>>())!;
    expect([row.reason, row.exit_code, row.gpu, row.comment, row.distro]).toEqual([null, null, null, null, null]);
  });

  it("refuses without consent, with the wrong schema and with bad JSON", async () => {
    for (const consent of [undefined, false, "true", 1]) {
      const r = await send({ consent });
      expect([r.status, r.body.error.code], String(consent)).toEqual([400, "consent_required"]);
    }
    expect((await send({ schema: 2 })).body.error.code).toBe("bad_report");
    expect((await call("POST", "/v1/reports", { raw: "{nope" })).body.error.code).toBe("bad_json");
    expect((await call("POST", "/v1/reports", { raw: "[]" })).body.error.code).toBe("bad_json");
    expect(await count()).toBe(0);
  });

  it("validates every field strictly", async () => {
    const wrong: Record<string, unknown>[] = [
      { launcherVersion: "v1" }, { launcherVersion: "1.2.3; drop" }, { launcherVersion: 138 },
      { os: "beos" }, { os: undefined }, { arch: "x".repeat(17) }, { arch: "x86 64" }, { arch: undefined },
      { lang: "fr" }, { kind: "other" }, { session: "mir" }, { pkg: "snap" },
      { reason: "Rust_No_Vulkan" }, { reason: "ab" }, { reason: "x".repeat(41) },
      { exitCode: 1.5 }, { exitCode: "4" }, { exitCode: 2 ** 31 },
      { mcVersion: "1.21 4" }, { clientTag: "t".repeat(41) }, { distro: "<b>x</b>" }, { distro: "d".repeat(49) },
      { osVersion: "o".repeat(65) }, { gpu: "g".repeat(201) }, { comment: "c".repeat(501) }, { comment: 5 },
      { sections: [] }, { sections: "x" }, { sections: undefined },
      { sections: [{ name: "system", text: "a" }, { name: "system", text: "b" }] },
      { sections: [{ name: "evil", text: "a" }] },
      { sections: [{ name: "system", text: 5 }] },
      { sections: [{ name: "system" }] },
      { sections: ["system"] },
      { sections: ["system", "launcher_log", "game_log", "crash", "system"].map((name) => ({ name, text: "a" })) },
    ];
    for (const over of wrong) {
      const r = await send(over);
      expect([r.status, r.body.error.code], JSON.stringify(over)).toEqual([400, "bad_report"]);
    }
    expect(await count()).toBe(0);
  });

  it("ignores fields it does not know and never stores them", async () => {
    const r = await send({ username: "ana", email: "ana@example.com", token: "secret-1234567", isAdmin: true, sections: [{ name: "system", text: "ok", extra: "x" }] });
    expect(r.status).toBe(201);
    const row = JSON.stringify(await env.DB.prepare("SELECT * FROM reports").first());
    for (const s of ["ana", "example.com", "secret-1234567"]) expect(row).not.toContain(s);
  });

  it("refuses any request from a browser (Origin present) without writing", async () => {
    const r = await send({}, { headers: { origin: "https://evil.example" } });
    expect([r.status, r.body.error.code]).toEqual([403, "browser_not_allowed"]);
    expect(r.text).not.toContain("access-control");
    expect(await count()).toBe(0);
    expect((await call("OPTIONS", "/v1/reports", { headers: { origin: "https://evil.example" } })).status).not.toBe(200);
  });

  it("caps the sections at 64 KiB and the whole request at 80 KB", async () => {
    const edge = "a".repeat(64 * 1024);
    expect((await send({ sections: [{ name: "game_log", text: edge }] })).status).toBe(201);
    const over = await send({ sections: [{ name: "game_log", text: edge + "a" }] });
    expect([over.status, over.body.error.code]).toEqual([413, "too_large"]);
    // Bytes, not characters: 3-byte characters add up faster.
    const wide = await send({ sections: [{ name: "game_log", text: "€".repeat(22_000) }] });
    expect(wide.status).toBe(413);
    // Two sections add up.
    expect((await send({ sections: [{ name: "system", text: "a".repeat(40_000) }, { name: "crash", text: "a".repeat(40_000) }] })).status).toBe(413);
    const huge = await call("POST", "/v1/reports", { raw: JSON.stringify(valid({ comment: "x".repeat(90_000) })) });
    expect([huge.status, huge.body.error.code]).toEqual([413, "too_large"]);
    expect(await count()).toBe(1);
  });

  it("cleans the text a second time on the server", async () => {
    const dirty = [
      "user ana@example.com logged in from 192.168.1.20 and 2001:db8:85a3::8a2e:370:7334",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789",
      "token=ghp_abcdefghijklmnopqrstuvwx and password: hunter2hunter2",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      "C:\\Users\\Pedro\\AppData\\Local\\x and C:\\\\Users\\\\Pedro\\\\y and /home/pedro/.local and /Users/pedro/Library",
      "uuid 123e4567-e89b-12d3-a456-426614174000 and 0123456789abcdef0123456789abcdef",
      "tunnel join foo-bar.trycloudflare.com and https://mi-pc-de-casa.example.org/x and https://piston-meta.mojang.com/v1",
      "Setting user: SteveSecret",
    ].join("\n");
    const r = await send({ comment: "mail me at ana@example.com", gpu: "GPU at /home/pedro/x 10.0.0.9", sections: [{ name: "game_log", text: dirty }] });
    expect(r.status).toBe(201);
    const row = (await env.DB.prepare("SELECT * FROM reports").first<Record<string, any>>())!;
    const all = JSON.stringify(row);
    for (const secret of ["ana@example.com", "192.168.1.20", "8a2e:370", "abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdef", "hunter2hunter2", "dBjftJeZ4CVPmB92", "Pedro", "pedro", "123e4567", "0123456789abcdef0123456789abcdef", "foo-bar.trycloudflare", "mi-pc-de-casa", "SteveSecret", "10.0.0.9"]) {
      expect(all, secret).not.toContain(secret);
    }
    expect(row.body).toContain("piston-meta.mojang.com");
    expect(row.comment).toContain("[mail]");
    expect(row.body).toContain("C:\\Users\\[user]");
  });

  it("limits each IP to 3 per hour with no write when refused, and tells how long to wait", async () => {
    const same = "198.51.100.5";
    for (let i = 0; i < 3; i++) expect((await send({}, { ip: same })).status).toBe(201);
    const before = await limitRows();
    const r = await send({}, { ip: same });
    expect([r.status, r.body.error.code]).toEqual([429, "rate_limited"]);
    expect(r.body.error.retryAfterSec).toBeGreaterThan(3000);
    expect(r.body.error.retryAfterSec).toBeLessThanOrEqual(3600);
    expect(await count()).toBe(3);
    // The shared counter table is not used.
    expect(await limitRows()).toBe(before);
    expect((await send({}, { ip: "198.51.100.6" })).status).toBe(201);
  });

  it("limits each IP to 8 per day", async () => {
    const same = "198.51.100.9";
    const h = await ipHash(SALT, same, now());
    for (let i = 0; i < 8; i++) await plant({ ipHash: h, createdAt: now() - 7200 - i });
    const r = await send({}, { ip: same });
    expect([r.status, r.body.error.code]).toEqual([429, "rate_limited"]);
    expect(r.body.error.retryAfterSec).toBeGreaterThan(60);
    expect(await count()).toBe(8);
  });

  it("limits all of them together to 300 per day, and frees the room as the day passes", async () => {
    await env.DB.batch(Array.from({ length: 300 }, (_, i) => env.DB.prepare("INSERT INTO reports (code, erase_hash, created_at, ip_hash, launcher_version, os, lang, kind, body, body_bytes) VALUES (?, 'x', ?, ?, '1.0.0', 'linux', 'es', 'rust', 'b', 1)").bind(`LR-${String(i).padStart(8, "0")}`, now() - 100, `h${i}`)));
    const r = await send({}, { ip: "198.51.100.77" });
    expect([r.status, r.body.error.code]).toEqual([429, "rate_limited"]);
    expect(await count()).toBe(300);
    await env.DB.prepare("UPDATE reports SET created_at = created_at - 90000").run();
    expect((await send({}, { ip: "198.51.100.77" })).status).toBe(201);
  });

  it("rotates the IP hash every day, so it cannot be followed", async () => {
    const t = 1_800_000_000;
    const a = await ipHash(SALT, "203.0.113.1", t);
    expect(await ipHash(SALT, "203.0.113.1", t + 60)).toBe(a);
    expect(await ipHash(SALT, "203.0.113.1", t + 86400)).not.toBe(a);
    expect(await ipHash(SALT, "203.0.113.2", t)).not.toBe(a);
    expect(await ipHash("another-salt-0123456789", "203.0.113.1", t)).not.toBe(a);
  });

  it("answers 503 reports_off without a salt, with a weak one, or when an admin turned it off", async () => {
    const req = () => new Request("https://api.test/v1/reports", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() }, body: JSON.stringify(valid()) });
    for (const REPORT_SALT of [undefined, "", "short"]) {
      const res = await worker.fetch(req(), { ...(env as unknown as Env), REPORT_SALT });
      expect([res.status, ((await res.json()) as any).error.code], String(REPORT_SALT)).toEqual([503, "reports_off"]);
    }
    expect(await count()).toBe(0);

    const { token } = await adminUser();
    expect((await call("PATCH", "/v1/admin/settings", { token, body: { features: { reports: false } } })).body.settings.features.reports).toBe(false);
    expect((await call("GET", "/v1/status")).body.features.reports).toBe(false);
    const r = await send();
    expect([r.status, r.body.error.code]).toEqual([503, "reports_off"]);
    expect(await count()).toBe(0);
    await call("PATCH", "/v1/admin/settings", { token, body: { features: { reports: true } } });
    expect((await send()).status).toBe(201);
  });
});

describe("DELETE /v1/reports/:code", () => {
  it("erases with the right key, and says the same for a wrong code, a wrong key and a missing key", async () => {
    const made = (await send()).body;
    const other = (await send()).body;
    const erase = (code: string, key?: string, headers: Record<string, string> = {}) => call("DELETE", `/v1/reports/${code}`, { headers: { ...(key ? { "x-erase-key": key } : {}), ...headers } });
    const wrongKey = await erase(made.code, other.eraseKey);
    const noKey = await erase(made.code);
    const unknown = await erase("LR-AAAAAAAA", made.eraseKey);
    const malformed = await erase("nope", made.eraseKey);
    for (const r of [wrongKey, noKey, unknown, malformed]) expect([r.status, r.body.error.code]).toEqual([404, "not_found"]);
    expect(new Set([wrongKey, noKey, unknown, malformed].map((r) => r.text)).size).toBe(1);
    expect(await count()).toBe(2);

    expect((await erase(made.code, made.eraseKey, { origin: "https://evil.example" })).status).toBe(403);
    const ok = await erase(made.code.toLowerCase(), made.eraseKey.toLowerCase());
    expect([ok.status, ok.text]).toEqual([204, ""]);
    expect(await count()).toBe(1);
    expect((await erase(made.code, made.eraseKey)).status).toBe(404);
    expect((await env.DB.prepare("SELECT code FROM reports").first<{ code: string }>())?.code).toBe(other.code);
  });

  it("works even while new reports are switched off", async () => {
    const made = (await send()).body;
    const { token } = await adminUser();
    await call("PATCH", "/v1/admin/settings", { token, body: { features: { reports: false } } });
    expect((await call("DELETE", `/v1/reports/${made.code}`, { headers: { "x-erase-key": made.eraseKey } })).status).toBe(204);
  });
});

describe("daily cleanup", () => {
  it("deletes reports after 30 days and drops the IP hash after 2", async () => {
    const day = 86400;
    const fresh = await plant({ createdAt: now() - 3600 });
    const old = await plant({ createdAt: now() - 3 * day });
    const nearEnd = await plant({ createdAt: now() - 29 * day });
    const gone = await plant({ createdAt: now() - 31 * day });
    await worker.scheduled(createScheduledController({ cron: "17 4 * * *" }), env as unknown as Env);
    const rows = (await env.DB.prepare("SELECT code, ip_hash AS ipHash FROM reports ORDER BY created_at DESC").all<{ code: string; ipHash: string | null }>()).results;
    expect(rows.map((r) => r.code)).toEqual([fresh, old, nearEnd]);
    expect(rows.map((r) => r.ipHash)).toEqual(["abcdabcdabcdabcd", null, null]);
    expect(rows.map((r) => r.code)).not.toContain(gone);
  });

  it("leaves reports alone on the 5-minute run", async () => {
    await plant({ createdAt: now() - 40 * 86400 });
    await worker.scheduled(createScheduledController({ cron: "*/5 * * * *" }), env as unknown as Env);
    expect(await count()).toBe(1);
  });
});

async function adminUser() {
  const r = await call("POST", "/v1/register", { body: { username: "root", password: "correct-horse", invite: "setup-secret-123", over13: true } });
  expect(r.status).toBe(201);
  return { token: r.body.token as string };
}

describe("administration", () => {
  it("is for admins only, on every route", async () => {
    const { token } = await adminUser();
    const invite = (await call("POST", "/v1/admin/invites", { token, body: { days: 7 } })).body.codes[0];
    const member = (await call("POST", "/v1/register", { body: { username: "member", password: "correct-horse", invite, over13: true } })).body.token as string;
    const id = (await env.DB.prepare("INSERT INTO reports (code, erase_hash, created_at, launcher_version, os, lang, kind, body, body_bytes) VALUES ('LR-22222222', 'x', 1, '1.0.0', 'linux', 'es', 'rust', 'b', 1) RETURNING id").first<{ id: number }>())!.id;
    for (const [method, path] of [["GET", "/v1/admin/reports"], ["GET", `/v1/admin/reports/${id}`], ["PATCH", `/v1/admin/reports/${id}`], ["DELETE", `/v1/admin/reports/${id}`]] as const) {
      expect((await call(method, path)).status, path).toBe(401);
      expect((await call(method, path, { token: member, ...(method === "PATCH" ? { body: { status: "seen" } } : {}) })).status, path).toBe(403);
    }
    expect(await count()).toBe(1);
  });

  it("lists, filters, summarizes the last 7 days, reads, updates and deletes, leaving an audit trail", async () => {
    const { token } = await adminUser();
    const a = await plant({ code: "LR-AAAAAAAA", reason: "rust_no_vulkan", os: "linux", version: "0.1.38", createdAt: now() - 60 });
    await plant({ code: "LR-BBBBBBBB", reason: "rust_no_vulkan", os: "linux", version: "0.1.38", createdAt: now() - 120 });
    await plant({ code: "LR-CCCCCCCC", reason: "rust_crashed", os: "windows", version: "0.1.37", createdAt: now() - 180, status: "fixed" });
    await plant({ code: "LR-DDDDDDDD", reason: null, os: "windows", version: "0.1.37", createdAt: now() - 40 * 86400 });

    const all = await call("GET", "/v1/admin/reports", { token });
    expect(all.status).toBe(200);
    expect(all.body.reports.map((r: any) => r.code)).toEqual(["LR-DDDDDDDD", "LR-CCCCCCCC", "LR-BBBBBBBB", "LR-AAAAAAAA"]);
    expect(Object.keys(all.body.reports[0]).sort()).toEqual(["bodyBytes", "code", "createdAt", "distro", "exitCode", "id", "kind", "launcherVersion", "mcVersion", "os", "reason", "status"]);
    expect(JSON.stringify(all.body)).not.toContain("ip_hash");
    expect(JSON.stringify(all.body)).not.toContain("abcdabcdabcdabcd");
    expect(all.body.facets).toEqual({ reason: [["rust_no_vulkan", 2], ["rust_crashed", 1]], os: [["linux", 2], ["windows", 1]], launcherVersion: [["0.1.38", 2], ["0.1.37", 1]] });

    const names = async (qs: string) => (await call("GET", `/v1/admin/reports?${qs}`, { token })).body.reports.map((r: any) => r.code);
    expect(await names("status=fixed")).toEqual(["LR-CCCCCCCC"]);
    expect(await names("reason=rust_no_vulkan")).toEqual(["LR-BBBBBBBB", "LR-AAAAAAAA"]);
    expect(await names("os=windows&status=new")).toEqual(["LR-DDDDDDDD"]);
    expect(await names("q=lr-aaaaaaaa")).toEqual(["LR-AAAAAAAA"]);
    const beforeId = all.body.reports[2].id;
    expect(await names(`before=${beforeId}`)).toEqual(["LR-AAAAAAAA"]);
    for (const qs of ["status=weird", "os=beos", "reason=NO%20WAY", "q=hello"]) expect((await call("GET", `/v1/admin/reports?${qs}`, { token })).body.error.code, qs).toBe("bad_report");

    const full = await call("GET", `/v1/admin/reports/${all.body.reports[3].id}`, { token });
    expect([full.status, full.body.code, full.body.body, full.body.note, full.body.lang]).toEqual([200, a, "body", null, "es"]);
    expect(JSON.stringify(full.body)).not.toContain("erase");
    expect(JSON.stringify(full.body)).not.toContain("abcdabcdabcdabcd");
    expect((await call("GET", "/v1/admin/reports/999999", { token })).status).toBe(404);

    const id = full.body.id;
    const patched = await call("PATCH", `/v1/admin/reports/${id}`, { token, body: { status: "seen", note: "  revisar driver  " } });
    expect([patched.status, patched.body.status]).toEqual([200, "seen"]);
    expect((await call("GET", `/v1/admin/reports/${id}`, { token })).body.note).toBe("revisar driver");
    expect((await call("PATCH", `/v1/admin/reports/${id}`, { token, body: { note: null } })).status).toBe(200);
    expect((await call("GET", `/v1/admin/reports/${id}`, { token })).body.note).toBeNull();
    for (const body of [{}, { status: "nope" }, { note: 5 }, { note: "n".repeat(501) }]) expect((await call("PATCH", `/v1/admin/reports/${id}`, { token, body })).body.error.code, JSON.stringify(body)).toBe("bad_report");
    expect((await call("PATCH", "/v1/admin/reports/999999", { token, body: { status: "seen" } })).status).toBe(404);

    const del = await call("DELETE", `/v1/admin/reports/${id}`, { token });
    expect([del.status, del.text]).toEqual([204, ""]);
    expect((await call("DELETE", `/v1/admin/reports/${id}`, { token })).status).toBe(404);
    expect(await count()).toBe(3);

    const audit = (await env.DB.prepare("SELECT action, target_type AS type, target_id AS target, detail FROM admin_audit ORDER BY id").all<any>()).results;
    expect(audit).toEqual([
      { action: "report.update", type: "report", target: id, detail: "status=seen note=set" },
      { action: "report.update", type: "report", target: id, detail: "note=cleared" },
      { action: "report.delete", type: "report", target: id, detail: null },
    ]);
  });

  it("keeps a stored report text out of anything but data: it is served as JSON, never as HTML", async () => {
    const { token } = await adminUser();
    const made = await send({ sections: [{ name: "crash", text: "<img src=x onerror=alert(1)><script>alert(2)</script>" }] });
    expect(made.status).toBe(201);
    const id = (await env.DB.prepare("SELECT id FROM reports").first<{ id: number }>())!.id;
    const res = await SELF.fetch(`https://api.test/v1/admin/reports/${id}`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(((await res.json()) as any).body).toContain("<script>");
  });
});

describe("the panel and the schema", () => {
  it("applies migration 0018 with its three indexes", async () => {
    const names = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'reports' AND type = 'index' AND name LIKE 'reports_%'").all<{ name: string }>()).results.map((x) => x.name).sort();
    expect(names).toEqual(["reports_created", "reports_ip", "reports_triage"]);
  });

  it("builds the reports section of the panel without innerHTML", async () => {
    const js = await (await env.ASSETS!.fetch("https://api.test/admin.js")).text();
    expect(js).toContain("reportesView");
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
  });

  it("describes the new data in the privacy page", async () => {
    const html = await (await env.ASSETS!.fetch("https://api.test/privacy")).text();
    expect(html).toContain("Error reports");
    expect(html).toContain("30 days");
    expect(html).toContain("LR-");
  });
});

describe("scrub", () => {
  it("removes what identifies a person, one case at a time", () => {
    const cases: [string, string, string][] = [
      ["email", "write ana.perez+x@mail.example.com now", "[mail]"],
      ["ipv4", "peer 8.8.8.8:25565", "[ip]:25565"],
      ["ipv6 full", "peer 2001:0db8:85a3:0000:0000:8a2e:0370:7334", "[ip6]"],
      ["ipv6 short", "peer fe80::1ff:fe23:4567:890a", "[ip6]"],
      ["ipv6 loopback", "peer ::1", "[ip6]"],
      ["bearer", "Authorization: Bearer abcdefghij1234567890", "Bearer [token]"],
      ["kv", "access_token=abcdef12345 ok", "access_token=[redacted]"],
      ["kv json", '"password": "hunter22"', '"password": "[redacted]"'],
      ["win path", "C:\\Users\\Ana Perez\\x", "C:\\Users\\[user]\\x"],
      ["win path slash", "C:/Users/ana/x", "C:/Users/[user]/x"],
      ["win json path", "C:\\\\Users\\\\ana\\\\x", "C:\\\\Users\\\\[user]\\\\x"],
      ["linux home", "/home/ana/.minecraft", "/home/[user]/.minecraft"],
      ["mac home", "/Users/ana/Library", "/Users/[user]/Library"],
      ["run user", "/run/user/1000/bus", "/run/user/[uid]/bus"],
      ["appimage", "/tmp/.mount_LitoraXYZ123/usr/lib", "/tmp/.mount_[x]/usr/lib"],
      ["wsl", "\\\\wsl$\\Ubuntu\\home", "\\\\wsl$\\[distro]\\home"],
      ["uuid", "UUID of player Ana is 123e4567-e89b-12d3-a456-426614174000", "UUID of player [user] is [uuid]"],
      ["hex", "key 0123456789abcdef0123456789abcdef01", "key [hex]"],
      ["tunnel", "join mi-server.playit.gg", "join [tunnel]"],
      ["host", "ws://casa-de-ana.local:25565/x", "ws://[host]:25565/x"],
      ["user line", "Setting user: Ana_123", "Setting user: [user]"],
    ];
    for (const [name, input, expected] of cases) expect(scrub(input), name).toContain(expected);
  });

  it("leaves what a developer needs", () => {
    for (const keep of ["[12:34:56] [main/INFO]: Starting", "net.minecraft.client.Main", "version 1.21.4 build 17.0.2", "libvulkan.so.1: cannot open shared object file", "std::io::Error", "https://piston-data.mojang.com/v1/x.jar", "https://github.com/PedroRouge/litoral-launcher", "exit code 4", "GLIBC_2.38 not found", "/usr/lib/x86_64-linux-gnu/libvulkan.so.1", "http://localhost:8080/x"]) {
      expect(scrub(keep), keep).toBe(keep);
    }
  });

  it("is idempotent and survives odd input", () => {
    const text = "ana@x.com /home/ana C:\\Users\\ana token=abcdef 10.1.2.3 Bearer abcdefghijkl https://pc-ana.example.org";
    const once = scrub(text);
    expect(scrub(once)).toBe(once);
    expect(scrub("")).toBe("");
    expect(() => scrub("é".repeat(50_000) + ":".repeat(5000) + "a".repeat(100_000))).not.toThrow();
  });

  it("keeps the end of a long text within the byte budget", () => {
    const text = Array.from({ length: 5000 }, (_, i) => `line ${i} €€€`).join("\n");
    const cut = keepTail(text, 10_000);
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(10_000);
    expect(cut.startsWith("[...recortado...]")).toBe(true);
    expect(cut.endsWith("line 4999 €€€")).toBe(true);
    expect(keepTail("short", 100)).toBe("short");
  });
});
