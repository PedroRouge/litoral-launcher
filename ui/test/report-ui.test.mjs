import assert from "node:assert/strict";
import test from "node:test";
import { exitCommand, codeText } from "../src/lib/errorText.ts";
import { clock, defaultInclude, expiresAt, hasComment, isReportCode, retryAfter, sendBlock, sendBytes, MAX_COMMENT } from "../src/lib/report.ts";
import { rustExitAdvice } from "../src/lib/rust.ts";

const base = { es: true, loaded: true, consent: true, wait: 0, disabled: false, unsafe: false, tooLong: false };
const sec = (name, bytes, included = true) => ({ name, label: { es: name, en: name }, lines: 1, bytes, text: "x", included });
const preview = { draftId: "d", expiresAt: 0, system: {}, sections: [sec("system", 100), sec("launcher_log", 1000), sec("game_log", 2000, false)], totalBytes: 3100, maxBytes: 65536, redactions: 2 };

test("retryAfter and clock", () => {
  assert.equal(retryAfter("retry_after=1800"), 1800);
  assert.equal(retryAfter("x retry_after=65"), 65);
  assert.equal(retryAfter(""), 0);
  assert.equal(retryAfter("retry_after=abc"), 0);
  assert.equal(clock(1800), "30:00");
  assert.equal(clock(65), "1:05");
  assert.equal(clock(3725), "1:02:05");
  assert.equal(clock(-3), "0:00");
});

test("Send stays off until consent, with a visible reason in each language", () => {
  assert.equal(sendBlock(base), null);
  assert.match(sendBlock({ ...base, consent: false }), /casilla/);
  assert.match(sendBlock({ ...base, consent: false, es: false }), /consent box/);
  assert.match(sendBlock({ ...base, loaded: false }), /vista previa/);
  assert.match(sendBlock({ ...base, wait: 125 }), /2:05/);
  assert.match(sendBlock({ ...base, disabled: true }), /desactivados/);
  assert.match(sendBlock({ ...base, unsafe: true }), /sensible/);
  assert.match(sendBlock({ ...base, tooLong: true, es: false }), new RegExp(String(MAX_COMMENT)));
});

test("sections and size", () => {
  assert.deepEqual(defaultInclude(preview), ["launcher_log"]);
  assert.equal(sendBytes(preview, [], ""), 100);
  assert.equal(sendBytes(preview, ["launcher_log", "game_log"], "hola"), 3104);
  assert.equal(sendBytes(preview, ["launcher_log"], "   "), 1100);
  assert.equal(hasComment("  "), false);
  assert.equal(hasComment(" a "), true);
});

test("report codes and expiry", () => {
  assert.ok(isReportCode("report_offline"));
  assert.ok(!isReportCode("rust_crashed"));
  assert.ok(!isReportCode(null));
  assert.equal(expiresAt({ sentAt: 1000, retentionDays: 30 }), 1000 + 30 * 86_400_000);
});

test("the command of a Linux exit follows the distribution", () => {
  assert.equal(exitCommand("rust_no_vulkan", "distro=debian"), "sudo apt install libvulkan1 mesa-vulkan-drivers");
  assert.match(exitCommand("rust_no_vulkan", "distro=fedora"), /^sudo dnf/);
  assert.match(exitCommand("rust_no_vulkan", "distro=suse"), /^sudo zypper/);
  assert.match(exitCommand("rust_no_vulkan", "distro=arch"), /^sudo pacman/);
  assert.equal(exitCommand("rust_no_vulkan", "distro=other"), "");
  assert.equal(exitCommand("rust_missing_library", "distro=debian lib=libasound.so.2"), "sudo apt install libasound2");
  assert.equal(exitCommand("rust_missing_library", ""), "");
  assert.equal(exitCommand("rust_crashed", "distro=debian"), "");
});

test("exit buttons keep one order: recovery, links, report, console", () => {
  for (const win of [true, false]) {
    for (const code of ["rust_no_vulkan", "rust_missing_library", "rust_glibc_too_old", "rust_no_display", "rust_crashed", "rust_early_exit", "rust_spawn_failed"]) {
      const f = rustExitAdvice(code, win).fixes;
      assert.equal(f.at(-1), "log", code);
      const r = f.indexOf("report");
      if (r >= 0) assert.equal(r, f.length - 2, `${code} report just before log`);
      assert.ok(!(win && f.includes("distro-help")), code);
      assert.ok(!(!win && f.includes("vcredist")), code);
    }
  }
  assert.ok(rustExitAdvice("rust_glibc_too_old", false).fixes.includes("report"));
});

test("the unsafe text tells the player what to do", () => {
  assert.match(codeText("report_unsafe", "", true), /Copiá el registro y revisalo/);
  assert.match(codeText("report_unsafe", "", false), /sensitive/);
});

import { readFileSync } from "node:fs";
import { scrub } from "../src/lib/mockScrub.ts";
import { createMockReport } from "../src/lib/mockReport.ts";
import { distroHelpUrl } from "../src/lib/rust.ts";
import { eraseFailText, fmtBytes } from "../src/lib/report.ts";

const store = new Map();
globalThis.window = { sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) } };

test("regression: the draft is built once when the dialog opens, never again because of a new `scope` object", () => {
  const src = readFileSync(new URL("../src/components/report/ReportDialog.tsx", import.meta.url), "utf8");
  assert.match(src, /const opened = useRef\(\{ scope, reason, exitCode, language \}\)/);
  assert.match(src, /\},\s*\[\]\);\s*\n\s*useEffect\(\(\) => \{ void load\(\)/, "load has no dependencies");
  for (const f of ["../src/views/Console.tsx", "../src/components/glass/PlayButton.tsx", "../src/components/report/MyReports.tsx"]) {
    const t = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.doesNotMatch(t, /<ReportDialog scope=\{\{/, `${f} passes a stable scope`);
  }
});

test("the mock cleans names, paths, emails, IPs and tokens, and counts the real changes", () => {
  const raw = [
    "[launcher] Signed in as tester (Litoral account)",
    "[launcher] Launching RustTest (26.3) with Litoral Rust Client",
    "path C:\\Users\\pedro\\AppData\\x and /home/pedro/.local and /root/a",
    "mail pedro@example.com from 192.168.1.20 ip 127.0.0.1",
    "Authorization: Bearer abcdef1234567890abcdef",
    "hash " + "a".repeat(40),
  ].join("\n");
  const r = scrub(raw, ["tester", "RustTest", "ab"]);
  for (const bad of ["tester", "RustTest", "pedro", "example.com", "192.168", "abcdef1234567890abcdef", "a".repeat(40)]) assert.ok(!r.text.includes(bad), bad);
  assert.match(r.text, /Signed in as <name> \(Litoral account\)/);
  assert.ok(r.text.includes("127.0.0.1"));
  assert.ok(r.count >= 9, `count ${r.count}`);
  assert.equal(scrub("nothing here", ["tester"]).count, 0);
});

test("the mock preview hides the account and instance names and its counter is not a constant", async () => {
  const m = createMockReport({ delay: async () => {}, names: () => ["tester", "RustTest"] });
  const p = await m.preview({ scope: { kind: "instance", id: "a" }, lines: ["[launcher] Signed in as tester (Litoral account)", "[launcher] Launching RustTest (26.3)"] });
  const all = p.sections.map((s) => s.text).join("\n");
  assert.ok(!/tester|RustTest/.test(all));
  assert.ok(p.redactions >= 2);
  const q = await m.preview({ scope: { kind: "launcher" } });
  assert.notEqual(q.redactions, p.redactions);
});

test("mockReport flags consent, expired (once) and server", async () => {
  const m = createMockReport({ delay: async () => {} });
  const go = async () => { const p = await m.preview({ scope: { kind: "launcher" } }); return m.send({ draftId: p.draftId, include: [], consent: true }); };
  store.set("mockReport", "consent");
  await assert.rejects(go(), /report_consent_required/);
  store.set("mockReport", "server");
  await assert.rejects(go(), /report_server_error/);
  store.set("mockReport", "expired");
  await assert.rejects(go(), /report_draft_expired/);
  assert.equal(store.get("mockReport") ?? null, null, "expired fires once");
  assert.match((await go()).code, /^LR-/);
});

test("noexec and a missing library on Linux go to the system help, with no reinstall", () => {
  const a = rustExitAdvice("rust_spawn_failed", false, "reason=noexec");
  assert.deepEqual(a.fixes, ["distro-help", "report", "log"]);
  assert.ok(rustExitAdvice("rust_spawn_failed", false, "").fixes.includes("reinstall"));
  assert.ok(rustExitAdvice("rust_spawn_failed", true, "reason=noexec").fixes.includes("reinstall"));
  const lib = rustExitAdvice("rust_missing_library", false, "");
  assert.equal(lib.fixes[0], "distro-help");
  assert.ok(!lib.fixes.includes("reinstall"));
  assert.ok(rustExitAdvice("rust_missing_library", true, "").fixes.includes("reinstall"));
  assert.ok(distroHelpUrl("rust_spawn_failed", "reason=noexec").endsWith("docs/LINUX.md#noexec"));
  assert.ok(distroHelpUrl("rust_glibc_too_old").endsWith("#glibc"));
  assert.ok(distroHelpUrl("rust_crashed").endsWith("docs/LINUX.md"));
  const doc = readFileSync(new URL("../../docs/LINUX.md", import.meta.url), "utf8");
  for (const id of ["noexec", "glibc", "display", "vulkan"]) assert.ok(doc.includes(`<a id="${id}"></a>`), id);
});

test("small sizes show bytes and a failed erase has its own words", () => {
  assert.equal(fmtBytes(150, "es"), "150 B");
  assert.equal(fmtBytes(2048, "en"), "2 KB");
  assert.match(eraseFailText(true), /No se pudo borrar el reporte/);
  assert.doesNotMatch(eraseFailText(false), /copy|save|log/i);
});

test("round 2: Linux texts have no Windows advice, the mock hides every known account and follows the instance type", async () => {
  const lib = codeText("rust_missing_library", "", true, false);
  assert.doesNotMatch(lib, /Visual C\+\+|Reinstal/);
  assert.match(codeText("rust_missing_library", "", true, true), /Visual C\+\+/);
  const nx = codeText("rust_spawn_failed", "reason=noexec", true, false);
  assert.doesNotMatch(nx, /Reinstal/);
  assert.match(nx, /remount,exec/);
  assert.match(codeText("rust_spawn_failed", "reason=noexec", false, true), /Reinstall/);
  assert.ok(distroHelpUrl("rust_missing_library", "distro=debian lib=libasound.so.2").endsWith("#libraries"));
  assert.ok(distroHelpUrl("rust_missing_library", "").endsWith("docs/LINUX.md"));
  assert.ok(readFileSync(new URL("../../docs/LINUX.md", import.meta.url), "utf8").includes('<a id="libraries"></a>'));

  const m = createMockReport({ delay: async () => {}, names: () => ["QaPlayer", "Mundo"], runtimeOf: (id) => (id === "j" ? "java" : "rust") });
  const p = await m.preview({ scope: { kind: "instance", id: "j" }, lines: ["[launcher] Launching Mundo (1.21) as QaPlayer"] });
  const all = p.sections.map((s) => s.text).join("\n");
  assert.ok(!/QaPlayer|Mundo/.test(all));
  assert.match(all, /Kind: launcher/);
  assert.ok(!/Rust Client/.test(all));
  assert.ok(p.redactions >= 2);
});
