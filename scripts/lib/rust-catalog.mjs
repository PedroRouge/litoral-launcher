// Shared rules of the Litoral Rust Client catalog (crates/launcher-core/src/rust_client/catalog.json).
// They mirror what the launcher itself enforces in catalog.rs (check_build / ARTIFACT_PREFIXES), so a catalog that
// passes here is not silently dropped by the launcher. Node built-ins only.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export const DEFAULT_REPO = "PedroRouge/litoral-launcher";
export const TAG_PREFIX = "rust-client-v";
export const MAX_ARTIFACT_BYTES = 700 * 1024 * 1024; // catalog.rs MAX_ARTIFACT_BYTES
export const CLIENT_ID = "litoral-rust-client";
// Hosts GitHub may redirect a release download to (catalog.rs REDIRECT_HOSTS).
export const REDIRECT_HOSTS = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
];

// One row per platform the launcher can install. `key` is how docs and gates name it.
export const PLATFORMS = {
  "windows-x86_64": { os: "windows", arch: "x86_64", file: (v) => `litoral-rust-client-${v}-windows-x64.zip`, exe: "litoral-rust-client/litoral-rust-client.exe" },
  "linux-x86_64": { os: "linux", arch: "x86_64", file: (v) => `litoral-rust-client-${v}-linux-x86_64.zip`, exe: "litoral-rust-client/litoral-rust-client" },
};
export const REQUIRED_PLATFORMS = Object.keys(PLATFORMS);

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)-litoral\.(\d+)$/;

export function parseVersion(v) {
  const m = VERSION_RE.exec(v);
  if (!m) throw new Error(`version ${JSON.stringify(v)} is not X.Y.Z-litoral.N`);
  return m.slice(1).map(Number);
}

/** -1, 0 or 1 like a comparator. Accepts "v0.2.16-litoral.1" too (catalog tag). */
export function compareVersions(a, b) {
  const pa = parseVersion(a.replace(/^v/, ""));
  const pb = parseVersion(b.replace(/^v/, ""));
  for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

export const releaseTag = (version) => `${TAG_PREFIX}${version}`;
export const assetUrl = (repo, version, file) => `https://github.com/${repo}/releases/download/${releaseTag(version)}/${file}`;
export const platformKey = (b) => `${b.os}-${b.arch}`;

const HASH_RE = /^[0-9a-f]{64}$/;

/** A relative path without `..`, drive letters, backslashes or a leading slash (catalog.rs safe_relative). */
export function safeRelative(p) {
  if (typeof p !== "string" || !p || p.length > 200) return false;
  if (/[\\:\0]/.test(p) || p.startsWith("/")) return false;
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/**
 * Checks the client entry of a parsed catalog. Returns a list of problems (empty = fine).
 * `require` is a list of platform keys that must be present.
 */
export function validateCatalog(catalog, { repo = DEFAULT_REPO, require = [] } = {}) {
  const problems = [];
  if (catalog?.schema !== 1) problems.push(`unsupported schema ${catalog?.schema}`);
  const client = (catalog?.clients ?? []).find((c) => c.id === CLIENT_ID);
  if (!client) return [...problems, `no client ${CLIENT_ID}`];
  let version = "";
  try {
    version = String(client.tag ?? "").replace(/^v/, "");
    parseVersion(version);
  } catch (e) {
    problems.push(`client tag: ${e.message}`);
  }
  const prefix = `https://github.com/${repo}/releases/download/${releaseTag(version)}/`;
  const seen = new Set();
  for (const b of client.builds ?? []) {
    const key = platformKey(b);
    const spec = PLATFORMS[key];
    const where = `build ${key}`;
    if (!spec) { problems.push(`${where}: unknown platform`); continue; }
    if (seen.has(key)) problems.push(`${where}: duplicated`);
    seen.add(key);
    if (!HASH_RE.test(String(b.sha256 ?? "").toLowerCase())) problems.push(`${where}: sha256 missing or malformed`);
    if (!Number.isInteger(b.size) || b.size <= 0 || b.size > MAX_ARTIFACT_BYTES) problems.push(`${where}: size ${b.size} out of range`);
    if (!safeRelative(b.exe)) problems.push(`${where}: unsafe exe ${JSON.stringify(b.exe)}`);
    else if (b.exe !== spec.exe) problems.push(`${where}: exe must be ${spec.exe} (is ${b.exe})`);
    if (typeof b.url !== "string" || !b.url.startsWith(prefix)) problems.push(`${where}: url must start with ${prefix}`);
    else {
      const file = b.url.slice(prefix.length);
      if (file !== spec.file(version)) problems.push(`${where}: asset must be named ${spec.file(version)} (is ${file})`);
    }
  }
  for (const key of require) if (!seen.has(key)) problems.push(`missing platform ${key}`);
  return problems;
}

export function sha256File(file) {
  return new Promise((ok, fail) => {
    const h = createHash("sha256");
    let size = 0;
    createReadStream(file).on("data", (d) => { h.update(d); size += d.length; }).on("error", fail).on("end", () => ok({ sha256: h.digest("hex"), size }));
  });
}

/** Hash and size of an https asset, following GitHub's redirect only to GitHub hosts. */
export async function sha256Url(url, { fetchImpl = fetch, timeoutMs = 300_000 } = {}) {
  const res = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const finalHost = new URL(res.url || url).hostname;
  if (!REDIRECT_HOSTS.includes(finalHost)) throw new Error(`${url} redirected to ${finalHost}, which the launcher would refuse`);
  const h = createHash("sha256");
  let size = 0;
  for await (const chunk of res.body) { h.update(chunk); size += chunk.length; }
  return { sha256: h.digest("hex"), size };
}

/** Compares every build of the catalog with what `measure(build)` returns ({sha256,size}). Returns problems. */
export async function verifyBuilds(catalog, measure) {
  const problems = [];
  const client = catalog.clients.find((c) => c.id === CLIENT_ID);
  for (const b of client?.builds ?? []) {
    const key = platformKey(b);
    try {
      const got = await measure(b);
      if (got.sha256 !== String(b.sha256).toLowerCase()) problems.push(`${key}: sha256 differs (catalog ${b.sha256}, asset ${got.sha256})`);
      if (got.size !== b.size) problems.push(`${key}: size differs (catalog ${b.size}, asset ${got.size})`);
    } catch (e) {
      problems.push(`${key}: ${e.message}`);
    }
  }
  return problems;
}

/** The "builds" array in the style of the committed file (2-space JSON, 6/8/10 spaces of indentation). */
export function renderBuilds(builds, eol = "\n") {
  const items = builds.map((b) =>
    [
      "        {",
      `          "os": ${JSON.stringify(b.os)},`,
      `          "arch": ${JSON.stringify(b.arch)},`,
      `          "url": ${JSON.stringify(b.url)},`,
      `          "sha256": ${JSON.stringify(b.sha256)},`,
      `          "size": ${b.size},`,
      `          "exe": ${JSON.stringify(b.exe)}`,
      "        }",
    ].join(eol),
  );
  return ["[", items.join("," + eol), "      ]"].join(eol);
}
