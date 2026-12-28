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

test("cancelling the native link dialog is a code, not a toast, and News closes", async () => {
  const { splitCode } = await import("../src/lib/errorText.ts");
  assert.deepEqual(splitCode("external_cancelled: cancelled"), { code: "external_cancelled", detail: "cancelled" });
  assert.deepEqual(splitCode("external_cancelled"), { code: "external_cancelled", detail: "" });
  assert.deepEqual(splitCode("java_invalid: not a working Java (x)"), { code: "java_invalid", detail: "not a working Java (x)" });
  assert.equal(splitCode("Could not reach the server."), null);
  const ipc = readFileSync("src/lib/ipc.ts", "utf8");
  assert.ok(ipc.includes('throw new Error("external_cancelled: cancelled")'), "mock uses the real wire format");
  assert.ok(readFileSync("src/hooks/useOpenExternal.ts", "utf8").includes('!== "external_cancelled"'));
  assert.ok(/a\.code === "external_cancelled"\) leave\(null\)/.test(readFileSync("src/views/News.tsx", "utf8")));
});

test("the mock Java checks refuse network and device paths like the backend", () => {
  const ipc = readFileSync("src/lib/ipc.ts", "utf8");
  assert.ok(ipc.includes("isNetworkPath(p)") && ipc.includes("isNetworkPath(path)"));
  const re = /^[\\/]{2}/;
  for (const p of ["\\\\h\\s\\java.exe", "//h/s/java.exe", "/\\h\\s\\java.exe", "\\/h\\s\\java.exe"]) assert.ok(re.test(p), p);
});
