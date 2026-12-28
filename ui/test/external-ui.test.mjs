import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { codeText } from "../src/lib/errorText.ts";

const walk = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
});

test("link and Java error codes read in both languages", () => {
  for (const code of ["external_url_invalid", "external_host_blocked", "external_open_failed", "external_cancelled", "java_invalid", "java_not_found"]) {
    assert.ok(codeText(code, "evil.example", true), `${code} es`);
    assert.ok(codeText(code, "evil.example", false), `${code} en`);
  }
  assert.match(codeText("external_host_blocked", "evil.example", false), /evil\.example/);
  assert.match(codeText("external_host_blocked", "evil.example", true), /evil\.example/);
  assert.match(codeText("java_invalid", "", true), /Java/);
});

test("every link goes through the backend: no plugin-opener, no window.open outside the browser mock", () => {
  for (const f of walk("src")) {
    const s = readFileSync(f, "utf8");
    assert.ok(!s.includes("plugin-opener"), `${f} imports plugin-opener`);
    if (!f.endsWith(join("lib", "ipc.ts"))) assert.ok(!/window\.open\(/.test(s), `${f} calls window.open`);
    assert.ok(!/openExternal\([^)]*\)\.catch\(\(\) => undefined\)/.test(s), `${f} swallows a link error`);
  }
});

test("report save no longer takes a destination from the page", () => {
  const ipc = readFileSync("src/lib/ipc.ts", "utf8");
  assert.ok(!/report_save_file", \{ args: \{[^}]*dest/.test(ipc));
  assert.ok(!readFileSync("src/components/report/ReportDialog.tsx", "utf8").includes("saveText"));
});

test("the page cannot vouch for a link: no confirmed flag, no run-while-typing Java check", () => {
  const ipc = readFileSync("src/lib/ipc.ts", "utf8");
  assert.ok(!/open_external", \{[^}]*confirmed/.test(ipc));
  assert.ok(!/openExternal\([^)]*,\s*(true|confirmed)/.test(readFileSync("src/views/News.tsx", "utf8")));
  assert.ok(ipc.includes('tauriInvoke<number>("probe_java_path"'));
  const settings = readFileSync("src/views/Settings.tsx", "utf8");
  const typing = settings.slice(settings.indexOf("ipc.validateJava"), settings.indexOf("ipc.validateJava") + 200);
  assert.ok(!typing.includes("probeJavaPath"));
  assert.ok(settings.includes("probeJavaPath"));
});
