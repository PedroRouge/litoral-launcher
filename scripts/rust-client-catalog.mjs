#!/usr/bin/env node
// Writes the Litoral Rust Client catalog entry for ALL platforms of one client version (windows-x86_64 and
// linux-x86_64 from the same build run). Idempotent: the same inputs give the same file, byte for byte.
// Procedure: docs/RUST_CLIENT_RELEASE.md. Node built-ins only.
//
//   node scripts/rust-client-catalog.mjs --version 0.2.16-litoral.2 \
//        --asset windows-x86_64=dist/litoral-rust-client-0.2.16-litoral.2-windows-x64.zip \
//        --asset linux-x86_64=dist/litoral-rust-client-0.2.16-litoral.2-linux-x86_64.zip \
//        --out catalog.json
//
// Options: --catalog <file>  base catalog (default: the one embedded in launcher-core)
//          --out <file>      where to write (default: the base file itself)
//          --repo <owner/name>   --date <YYYY-MM-DD> (default: today, UTC; ignored when nothing else changes)
//          --allow-partial   do not demand every platform (only for local experiments)
//
// Rules: every platform of PLATFORMS must be given; the version may not go backwards; an already published
// version may only be re-written with the very same hashes (assets are immutable once published).

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLIENT_ID, DEFAULT_REPO, PLATFORMS, REQUIRED_PLATFORMS, assetUrl, compareVersions, releaseTag,
  renderBuilds, sha256File, validateCatalog,
} from "./lib/rust-catalog.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const embedded = join(root, "crates/launcher-core/src/rust_client/catalog.json");

function parseArgs(argv) {
  const o = { assets: {}, repo: DEFAULT_REPO };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--allow-partial") o.partial = true;
    else if (a === "--asset") {
      const [key, ...rest] = String(argv[++i] ?? "").split("=");
      const file = rest.join("=");
      if (!PLATFORMS[key] || !file) throw new Error(`--asset needs <${REQUIRED_PLATFORMS.join("|")}>=<zip>`);
      o.assets[key] = file;
    } else if (["--version", "--catalog", "--out", "--repo", "--date"].includes(a)) o[a.slice(2)] = argv[++i];
    else throw new Error(`Unknown option ${a}`);
  }
  return o;
}

/** Pure part, used by the tests: base catalog text + measured assets -> new catalog text. */
export function buildCatalogText(raw, { version, repo = DEFAULT_REPO, measured, date, partial = false }) {
  const base = JSON.parse(raw);
  const client = base.clients.find((c) => c.id === CLIENT_ID);
  if (!client) throw new Error(`the base catalog has no ${CLIENT_ID}`);
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";

  const keys = Object.keys(measured);
  if (!partial) {
    const lacking = REQUIRED_PLATFORMS.filter((k) => !keys.includes(k));
    if (lacking.length) throw new Error(`missing platform(s): ${lacking.join(", ")}. A release without every platform would break "same release for Windows and Linux".`);
  }

  const current = String(client.tag ?? "").replace(/^v/, "");
  const cmp = current ? compareVersions(version, current) : 1;
  if (cmp < 0) throw new Error(`version ${version} is older than the catalog's ${current}.`);
  const builds = keys.map((key) => {
    const spec = PLATFORMS[key];
    return { os: spec.os, arch: spec.arch, url: assetUrl(repo, version, spec.file(version)), sha256: measured[key].sha256, size: measured[key].size, exe: spec.exe };
  });
  if (cmp === 0) {
    // Same version: only allowed when the hashes are the published ones (a re-run), never to swap an asset.
    for (const b of builds) {
      const old = (client.builds ?? []).find((x) => x.os === b.os && x.arch === b.arch);
      if (old && (old.sha256 !== b.sha256 || old.size !== b.size)) {
        throw new Error(`version ${version} is already in the catalog with another hash for ${b.os}-${b.arch}; assets are never replaced, bump -litoral.N.`);
      }
    }
  }

  let text = raw;
  const once = (re, to) => {
    if (!re.test(text)) throw new Error(`catalog.json: ${re} not found`);
    text = text.replace(re, () => to);
  };
  const unchanged = cmp === 0 && JSON.stringify(client.builds) === JSON.stringify(builds);
  if (!unchanged) once(/"updated":\s*"[^"]*"/, `"updated": "${date ?? new Date().toISOString().slice(0, 10)}"`);
  once(/"tag":\s*"[^"]*"/, `"tag": "v${version}"`);
  once(/"sourceUrl":\s*"[^"]*"/, `"sourceUrl": "https://github.com/${repo}/tree/${releaseTag(version)}/rust-client"`);
  once(/"builds":\s*\[[^\]]*\]/, `"builds": ${renderBuilds(builds, eol)}`);

  const problems = validateCatalog(JSON.parse(text), { repo, require: partial ? [] : REQUIRED_PLATFORMS });
  if (problems.length) throw new Error(`the resulting catalog is invalid:\n  - ${problems.join("\n  - ")}`);
  return text;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.version) throw new Error("--version X.Y.Z-litoral.N is required");
  const catalogPath = resolve(o.catalog ?? embedded);
  const measured = {};
  for (const [key, file] of Object.entries(o.assets)) {
    const expected = PLATFORMS[key].file(o.version);
    if (basename(file) !== expected) throw new Error(`${key}: the zip must be named ${expected} (is ${basename(file)}); the catalog URL is built from it.`);
    measured[key] = await sha256File(resolve(file));
    console.log(`${key.padEnd(15)} ${measured[key].sha256} ${measured[key].size} ${file}`);
  }
  const text = buildCatalogText(readFileSync(catalogPath, "utf8"), { version: o.version, repo: o.repo, measured, date: o.date, partial: o.partial });
  const out = resolve(o.out ?? catalogPath);
  writeFileSync(out, text);
  console.log(`catalog written: ${out} (tag v${o.version})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
}
