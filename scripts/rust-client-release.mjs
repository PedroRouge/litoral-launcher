#!/usr/bin/env node
// Publishes the Litoral Rust Client zip as an asset of a PRE-RELEASE of this repository and keeps the
// embedded catalog (crates/launcher-core/src/rust_client/catalog.json) in step with it.
// Procedure and order: docs/RUST_CLIENT_RELEASE.md. Only node built-ins, git, gh and cargo are used.
//
//   node scripts/rust-client-release.mjs --version 0.2.16-litoral.1            # hash the zip in rust-client/dist, update catalog.json, run the catalog tests, print the gh command
//   node scripts/rust-client-release.mjs --version 0.2.16-litoral.1 --build    # first run rust-client/build.ps1 (clone Pomme, patch, compile, package)
//   node scripts/rust-client-release.mjs --version 0.2.16-litoral.1 --publish  # also create the pre-release and check what GitHub serves
//
// Options: --zip <path>  --target <branch|sha> (default main)  --repo <owner/name>  --no-test  --no-catalog
// The release tag is rust-client-v<version>; it is independent of the launcher's vX.Y.Z tags, is always a
// pre-release and never `latest`, so the updater and the installer never see it.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync, createReadStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const catalogPath = join(root, "crates/launcher-core/src/rust_client/catalog.json");
const dist = join(root, "rust-client/dist");

function args(argv) {
  const o = { target: "main", repo: "PedroRouge/litoral-launcher" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (["--build", "--publish", "--no-test", "--no-catalog"].includes(a)) o[a.slice(2).replace("-", "")] = true;
    else if (["--version", "--zip", "--target", "--repo"].includes(a)) o[a.slice(2)] = argv[++i];
    else throw new Error(`Unknown option ${a}`);
  }
  return o;
}

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: root, stdio: "inherit", shell: false, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(" ")} failed (${r.status ?? r.error})`);
}

function out(cmd, cmdArgs) {
  const r = spawnSync(cmd, cmdArgs, { cwd: root, encoding: "utf8" });
  return { code: r.status, text: (r.stdout ?? "").trim() };
}

function sha256(file) {
  return new Promise((ok, fail) => {
    const h = createHash("sha256");
    createReadStream(file).on("data", (d) => h.update(d)).on("error", fail).on("end", () => ok(h.digest("hex")));
  });
}

const o = args(process.argv.slice(2));
if (!o.version || !/^\d+\.\d+\.\d+-litoral\.\d+$/.test(o.version)) {
  throw new Error("--version X.Y.Z-litoral.N is required (for example 0.2.16-litoral.1)");
}
const tag = `rust-client-v${o.version}`;
const catalogTag = `v${o.version}`;
const zipName = `litoral-rust-client-${o.version}-windows-x64.zip`;

if (o.build) {
  run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "rust-client/build.ps1"), "-Version", o.version]);
}

const zip = resolve(o.zip ?? join(dist, zipName));
if (!existsSync(zip)) throw new Error(`The zip is not there: ${zip}. Run with --build, or rust-client/package.ps1.`);
const zipFile = zip.split(/[\\/]/).pop();
if (zipFile !== zipName) throw new Error(`The zip must be named ${zipName} (it is ${zipFile}): the catalog URL is built from it.`);
const hash = await sha256(zip);
const size = statSync(zip).size;
const url = `https://github.com/${o.repo}/releases/download/${tag}/${zipName}`;
console.log(`zip    ${zip}\nsha256 ${hash}\nsize   ${size}\nurl    ${url}`);

if (!o["nocatalog"]) {
  // Edited as text, not re-serialized, so the diff of the catalog stays small.
  const raw = readFileSync(catalogPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const build = [
    "[",
    "        {",
    '          "os": "windows",',
    '          "arch": "x86_64",',
    `          "url": ${JSON.stringify(url)},`,
    `          "sha256": ${JSON.stringify(hash)},`,
    `          "size": ${size},`,
    '          "exe": "litoral-rust-client/litoral-rust-client.exe"',
    "        }",
    "      ]",
  ].join(eol);
  const once = (re, to) => {
    if (!re.test(raw2)) throw new Error(`catalog.json: ${re} not found`);
    raw2 = raw2.replace(re, () => to);
  };
  let raw2 = raw;
  once(/"updated":\s*"[^"]*"/, `"updated": "${new Date().toISOString().slice(0, 10)}"`);
  once(/"tag":\s*"[^"]*"/, `"tag": "${catalogTag}"`);
  once(/"sourceUrl":\s*"[^"]*"/, `"sourceUrl": "https://github.com/${o.repo}/tree/${tag}/rust-client"`);
  once(/"builds":\s*\[[^\]]*\]/, `"builds": ${build}`);
  const client = JSON.parse(raw2).clients.find((c) => c.id === "litoral-rust-client");
  if (client?.tag !== catalogTag || client.builds?.[0]?.sha256 !== hash) throw new Error("catalog.json was not updated as expected");
  writeFileSync(catalogPath, raw2);
  console.log(`catalog.json updated (${catalogTag}). Commit it.`);
}

if (!o["notest"]) {
  // The embedded catalog must parse, keep its build and satisfy the URL allowlist.
  run("cargo", ["test", "-p", "launcher-core", "rust_client::catalog"]);
}

const notes = [
  `Litoral Rust Client ${o.version} (BETA, experimental): Minecraft client written in Rust, a fork of Pomme (GPL-3.0).`,
  "Windows x64. Needs a GPU with Vulkan 1.2. Litoral accounts only. No mods. Litoral servers and LAN worlds only.",
  "",
  `Installed by Litoral Launcher from its Rust instances; sha256 ${hash}.`,
  `Source code: Pomme tag client-v0.2.16+26.3 plus the patches in rust-client/patches at tag ${tag} of https://github.com/${o.repo}; rebuild with rust-client/build.ps1.`,
  "Licenses: GPL-3.0-or-later (Pomme and these changes), AGPL-3.0 (SteelMC), LGPL (OpenAL Soft): see THIRD_PARTY_LICENSES.md inside the zip.",
  "",
  "This pre-release is not a launcher update.",
].join("\n");
const ghArgs = [
  "release", "create", tag, zip, join(dist, "sha256sums.txt"),
  "--repo", o.repo, "--target", o.target, "--prerelease", "--latest=false",
  "--title", `Litoral Rust Client ${o.version} (beta)`, "--notes", notes,
];

if (!o.publish) {
  console.log("\nTo publish (after the PR is merged, so that tag " + tag + " contains rust-client/):\n  gh " + ghArgs.slice(0, -2).map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(" ") + " --notes <text>\nor re-run with --publish.");
  process.exit(0);
}

if (!existsSync(join(dist, "sha256sums.txt"))) throw new Error("rust-client/dist/sha256sums.txt is missing (package.ps1 writes it).");
if (out("gh", ["release", "view", tag, "--repo", o.repo]).code === 0) {
  throw new Error(`Release ${tag} already exists. Assets are never replaced under a published hash: bump the -litoral.N number.`);
}
run("gh", ghArgs);

// What GitHub serves must be the file the catalog pins.
const check = join(dist, "check-download");
run("gh", ["release", "download", tag, "--repo", o.repo, "--pattern", zipName, "--dir", check, "--clobber"]);
const served = await sha256(join(check, zipName));
if (served !== hash) throw new Error(`The published asset has another hash (${served}).`);
const info = JSON.parse(out("gh", ["release", "view", tag, "--repo", o.repo, "--json", "isPrerelease,isDraft,url"]).text);
if (!info.isPrerelease || info.isDraft) throw new Error("The release must be a published pre-release.");
const latest = out("gh", ["release", "view", "--repo", o.repo, "--json", "tagName", "--jq", ".tagName"]).text;
if (latest === tag) throw new Error("The client release became `latest`: the launcher updater would see it. Fix it now.");
console.log(`OK  ${info.url}\n    hash served = hash in catalog; pre-release; latest is still ${latest || "(none)"}`);
