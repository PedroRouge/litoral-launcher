#!/usr/bin/env node
// Adds the Linux packages to the latest.json the Windows job already published, and refuses to write
// anything that would leave the Windows launchers without their entry.
//
//   node scripts/merge-latest.mjs --latest latest.json --dir linux/ --repo owner/name --tag v1.2.3 --out merged.json
//
// --dir holds the files named Litoral-Launcher_<v>_amd64.AppImage, Litoral-Launcher_<v>_amd64.deb and
// Litoral-Launcher-<v>-1.x86_64.rpm, each with its .sig. Packages that are missing are left out.
// The keys are the ones tauri-plugin-updater looks up: linux-x86_64-<appimage|deb|rpm>.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith("--") ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []),
);
for (const key of ["latest", "dir", "repo", "tag", "out"]) {
  if (!args[key]) throw new Error(`Missing --${key}.`);
}
const version = args.tag.replace(/^v/, "");

function fail(message) {
  console.error(`merge-latest: ${message}`);
  process.exit(1);
}

const latest = JSON.parse(readFileSync(args.latest, "utf8"));
if (latest.version !== version) fail(`latest.json is for ${latest.version}, not ${version}.`);
const windows = latest.platforms?.["windows-x86_64"];
if (!windows?.signature || !/^https:\/\/\S+\.exe$/.test(windows.url ?? "")) {
  fail("latest.json has no complete windows-x86_64 entry to start from.");
}

const packages = {
  "linux-x86_64-appimage": `Litoral-Launcher_${version}_amd64.AppImage`,
  "linux-x86_64-deb": `Litoral-Launcher_${version}_amd64.deb`,
  "linux-x86_64-rpm": `Litoral-Launcher-${version}-1.x86_64.rpm`,
};

const added = [];
for (const [key, name] of Object.entries(packages)) {
  const sigFile = path.join(args.dir, `${name}.sig`);
  if (!existsSync(path.join(args.dir, name)) || !existsSync(sigFile)) continue;
  const signature = readFileSync(sigFile, "utf8").trim();
  if (!signature) fail(`${sigFile} is empty.`);
  latest.platforms[key] = { signature, url: `https://github.com/${args.repo}/releases/download/${args.tag}/${name}` };
  added.push(key);
}

// Whatever happens above, Windows must come out exactly as it went in.
const after = latest.platforms["windows-x86_64"];
if (after.signature !== windows.signature || after.url !== windows.url) fail("the windows-x86_64 entry changed.");
for (const [key, entry] of Object.entries(latest.platforms)) {
  if (!entry.signature || !entry.url?.startsWith("https://")) fail(`${key} is incomplete.`);
}

writeFileSync(args.out, `${JSON.stringify(latest, null, 2)}\n`);
console.log(`latest.json: windows-x86_64 kept, added ${added.length ? added.join(", ") : "nothing"}.`);
