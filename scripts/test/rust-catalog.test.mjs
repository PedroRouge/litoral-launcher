// node --test scripts/test/   (Node built-ins only, no network: fake fetch and temp files)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildCatalogText } from "../rust-client-catalog.mjs";
import { compareVersions, sha256Url, validateCatalog, verifyBuilds } from "../lib/rust-catalog.mjs";

const scripts = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const embeddedText = readFileSync(join(scripts, "../crates/launcher-core/src/rust_client/catalog.json"), "utf8");
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const both = (w = H1, l = H2) => ({ "windows-x86_64": { sha256: w, size: 34_000_000 }, "linux-x86_64": { sha256: l, size: 30_000_000 } });
const client = (text) => JSON.parse(text).clients[0];

test("versions compare numerically, not as text", () => {
  assert.equal(compareVersions("0.2.16-litoral.2", "0.2.16-litoral.10"), -1);
  assert.equal(compareVersions("v0.3.0-litoral.1", "0.2.16-litoral.9"), 1);
  assert.equal(compareVersions("0.2.16-litoral.1", "v0.2.16-litoral.1"), 0);
  assert.throws(() => compareVersions("1.2.3", "1.2.3-litoral.1"));
});

test("a new version writes one entry per platform with its own exe and url", () => {
  const text = buildCatalogText(embeddedText, { version: "0.2.16-litoral.2", measured: both(), date: "2026-12-25" });
  const c = client(text);
  assert.equal(c.tag, "v0.2.16-litoral.2");
  assert.deepEqual(c.builds.map((b) => `${b.os}-${b.arch}`), ["windows-x86_64", "linux-x86_64"]);
  assert.equal(c.builds[1].exe, "litoral-rust-client/litoral-rust-client");
  assert.equal(c.builds[0].exe, "litoral-rust-client/litoral-rust-client.exe");
  assert.match(c.builds[1].url, /rust-client-v0\.2\.16-litoral\.2\/litoral-rust-client-0\.2\.16-litoral\.2-linux-x86_64\.zip$/);
  assert.match(c.sourceUrl, /tree\/rust-client-v0\.2\.16-litoral\.2\/rust-client$/);
  assert.deepEqual(validateCatalog(JSON.parse(text), { require: ["windows-x86_64", "linux-x86_64"] }), []);
  // The rest of the file (versions list, notes) is untouched.
  assert.deepEqual(c.versions, client(embeddedText).versions);
});

test("it is idempotent: running again with the same inputs gives the same bytes", () => {
  const once = buildCatalogText(embeddedText, { version: "0.2.16-litoral.2", measured: both(), date: "2026-12-25" });
  const twice = buildCatalogText(once, { version: "0.2.16-litoral.2", measured: both(), date: "2027-01-01" });
  assert.equal(twice, once);
});

test("a platform missing is refused unless explicitly partial", () => {
  const only = { "windows-x86_64": both()["windows-x86_64"] };
  assert.throws(() => buildCatalogText(embeddedText, { version: "0.2.16-litoral.2", measured: only }), /missing platform.*linux-x86_64/);
  assert.doesNotThrow(() => buildCatalogText(embeddedText, { version: "0.2.16-litoral.2", measured: only, partial: true }));
});

test("the version cannot go back and a published version cannot change its hash", () => {
  const v2 = buildCatalogText(embeddedText, { version: "0.2.16-litoral.2", measured: both(), date: "2026-12-25" });
  assert.throws(() => buildCatalogText(v2, { version: "0.2.16-litoral.1", measured: both() }), /older/);
  assert.throws(() => buildCatalogText(v2, { version: "0.2.16-litoral.2", measured: both(H2, H1) }), /never replaced/);
});

test("validateCatalog rejects foreign hosts, wrong exe, bad hash and duplicated platforms", () => {
  const good = JSON.parse(buildCatalogText(embeddedText, { version: "0.2.16-litoral.2", measured: both(), date: "2026-12-25" }));
  const mutate = (fn) => { const c = structuredClone(good); fn(c.clients[0].builds); return validateCatalog(c, { require: ["windows-x86_64", "linux-x86_64"] }); };
  assert.match(mutate((b) => { b[1].url = "https://evil.example/x.zip"; }).join("\n"), /url must start with/);
  assert.match(mutate((b) => { b[1].url = b[1].url.replace("rust-client-v0.2.16-litoral.2/", "rust-client-v0.2.16-litoral.1/"); }).join("\n"), /url must start with/);
  assert.match(mutate((b) => { b[1].exe = "../litoral-rust-client"; }).join("\n"), /unsafe exe/);
  assert.match(mutate((b) => { b[1].exe = "litoral-rust-client/litoral-rust-client.exe"; }).join("\n"), /exe must be/);
  assert.match(mutate((b) => { b[0].sha256 = "xyz"; }).join("\n"), /sha256/);
  assert.match(mutate((b) => { b[0].size = 701 * 1024 * 1024; }).join("\n"), /size/);
  assert.match(mutate((b) => { b.pop(); }).join("\n"), /missing platform linux-x86_64/);
  assert.match(mutate((b) => { b.push({ ...b[0] }); }).join("\n"), /duplicated/);
  assert.match(mutate((b) => { b[1].url = b[1].url.replace("linux-x86_64.zip", "linux-x64.zip"); }).join("\n"), /asset must be named/);
});

test("verifyBuilds reports differing hashes and unreachable assets", async () => {
  const cat = JSON.parse(buildCatalogText(embeddedText, { version: "0.2.16-litoral.2", measured: both(), date: "2026-12-25" }));
  const ok = await verifyBuilds(cat, async (b) => ({ sha256: b.os === "windows" ? H1 : H2, size: b.size }));
  assert.deepEqual(ok, []);
  const bad = await verifyBuilds(cat, async (b) => {
    if (b.os === "linux") throw new Error("HTTP 404");
    return { sha256: H2, size: b.size };
  });
  assert.equal(bad.length, 2);
  assert.match(bad[0], /windows-x86_64: sha256 differs/);
  assert.match(bad[1], /linux-x86_64: HTTP 404/);
});

test("sha256Url hashes the body and refuses a redirect to a foreign host", async () => {
  const body = new Uint8Array([1, 2, 3, 4]);
  const fake = (finalUrl, status = 200) => async () => ({ ok: status === 200, status, url: finalUrl, body: (async function* () { yield body; })() });
  const got = await sha256Url("https://github.com/x", { fetchImpl: fake("https://release-assets.githubusercontent.com/y") });
  assert.equal(got.size, 4);
  assert.equal(got.sha256, "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a");
  await assert.rejects(sha256Url("https://github.com/x", { fetchImpl: fake("https://evil.example/y") }), /redirected to evil/);
  await assert.rejects(sha256Url("https://github.com/x", { fetchImpl: fake("https://github.com/x", 404) }), /HTTP 404/);
});

test("CLI: the generator and the gate work together on local assets", () => {
  const dir = mkdtempSync(join(tmpdir(), "litoral-catalog-"));
  const v = "0.2.16-litoral.2";
  const win = join(dir, `litoral-rust-client-${v}-windows-x64.zip`);
  const lin = join(dir, `litoral-rust-client-${v}-linux-x86_64.zip`);
  writeFileSync(win, "windows zip");
  writeFileSync(lin, "linux zip");
  const out = join(dir, "catalog.json");
  const gen = (...extra) => spawnSync(process.execPath, [join(scripts, "rust-client-catalog.mjs"), "--version", v, "--out", out, "--date", "2026-12-25", ...extra], { encoding: "utf8" });
  const check = (...extra) => spawnSync(process.execPath, [join(scripts, "rust-catalog-check.mjs"), "--catalog", out, ...extra], { encoding: "utf8" });

  const partial = gen("--asset", `windows-x86_64=${win}`);
  assert.notEqual(partial.status, 0);
  assert.match(partial.stderr, /missing platform/);

  const full = gen("--asset", `windows-x86_64=${win}`, "--asset", `linux-x86_64=${lin}`);
  assert.equal(full.status, 0, full.stderr);
  const first = readFileSync(out, "utf8");
  const ok = check("--assets-dir", dir);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /windows-x86_64, linux-x86_64/);

  const again = gen("--catalog", out, "--asset", `windows-x86_64=${win}`, "--asset", `linux-x86_64=${lin}`);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readFileSync(out, "utf8"), first);

  writeFileSync(lin, "linux zip tampered");
  const bad = check("--assets-dir", dir);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /linux-x86_64: sha256 differs/);

  // The embedded catalog today has only Windows: the gate says so by default and passes with --no-require.
  const emb = spawnSync(process.execPath, [join(scripts, "rust-catalog-check.mjs")], { encoding: "utf8" });
  assert.notEqual(emb.status, 0);
  assert.match(emb.stderr, /missing platform linux-x86_64/);
  assert.equal(spawnSync(process.execPath, [join(scripts, "rust-catalog-check.mjs"), "--no-require"], { encoding: "utf8" }).status, 0);
});

test("rust-catalog-branch.sh pushes to the remote with GH_TOKEN set and never prints the token", () => {
  const bare = join(mkdtempSync(join(tmpdir(), "rc-bare-")), "remote.git").replace(/\\/g, "/");
  assert.equal(spawnSync("git", ["init", "--bare", "--quiet", bare], { encoding: "utf8" }).status, 0);
  const r = spawnSync("bash", [join(scripts, "rust-catalog-branch.sh"), "--seed", "--push"], {
    encoding: "utf8",
    env: { ...process.env, REMOTE_URL: bare, GH_TOKEN: "ghs_FAKE_TOKEN_FOR_TEST_0123456789" },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(!(r.stdout + r.stderr).includes("FAKE_TOKEN"));
  const ref = spawnSync("git", ["--git-dir", bare, "rev-parse", "--verify", "refs/heads/rust-catalog"], { encoding: "utf8" });
  assert.equal(ref.status, 0);
});
