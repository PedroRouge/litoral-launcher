#!/usr/bin/env node
// Gate for the Litoral Rust Client catalog. Fails (exit 1) unless every required platform is present, the
// URLs satisfy the launcher's allowlist and (optionally) the published assets have the hashes the catalog pins.
// Used by release.yml (job client-gate), rust-client.yml (before updating the catalog branch) and ci.yml.
// Node built-ins only.
//
//   node scripts/rust-catalog-check.mjs                                       # embedded catalog, structure only
//   node scripts/rust-catalog-check.mjs --catalog <file|https-url> --verify-download
//   node scripts/rust-catalog-check.mjs --catalog catalog.json --assets-dir dist   # hashes of local zips (dry run)
//
// Options: --require windows-x86_64,linux-x86_64 (default: both)   --no-require   --repo <owner/name>
//          --verify-download  download every asset from its URL (200, size, sha256)
//          --assets-dir <dir> compare local files (by file name) instead of downloading
//          --out <file>       copy the checked catalog there (release.yml uses it as the embedded one)

import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_REPO, REQUIRED_PLATFORMS, sha256File, sha256Url, validateCatalog, verifyBuilds } from "./lib/rust-catalog.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const embedded = join(root, "crates/launcher-core/src/rust_client/catalog.json");

function parseArgs(argv) {
  const o = { repo: DEFAULT_REPO, require: REQUIRED_PLATFORMS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--verify-download") o.verify = true;
    else if (a === "--no-require") o.require = [];
    else if (a === "--require") o.require = String(argv[++i] ?? "").split(",").filter(Boolean);
    else if (["--catalog", "--repo", "--assets-dir", "--out"].includes(a)) o[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[++i];
    else throw new Error(`Unknown option ${a}`);
  }
  return o;
}

async function load(source) {
  if (/^https:\/\//.test(source)) {
    const res = await fetch(source, { signal: AbortSignal.timeout(30_000), headers: { "cache-control": "no-cache" } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${source}`);
    return await res.text();
  }
  return readFileSync(resolve(source), "utf8");
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const raw = await load(o.catalog ?? embedded);
  if (raw.length > 512 * 1024) throw new Error("the catalog is bigger than the launcher accepts (512 KiB)");
  const catalog = JSON.parse(raw);
  const problems = validateCatalog(catalog, { repo: o.repo, require: o.require });
  const client = catalog.clients?.find((c) => c.id === "litoral-rust-client");
  if (!problems.length && (o.verify || o.assetsDir)) {
    const measure = o.assetsDir
      ? (b) => sha256File(join(resolve(o.assetsDir), basename(new URL(b.url).pathname)))
      : (b) => sha256Url(b.url);
    problems.push(...(await verifyBuilds(catalog, measure)));
  }
  if (problems.length) {
    console.error("Rust client catalog is NOT ready:");
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  const platforms = (client?.builds ?? []).map((b) => `${b.os}-${b.arch}`).join(", ");
  console.log(`OK: ${client?.tag} has ${platforms}${o.verify ? " (assets downloaded and hashes match)" : o.assetsDir ? " (local assets match)" : ""}.`);
  if (o.out) writeFileSync(resolve(o.out), raw);
}

main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
