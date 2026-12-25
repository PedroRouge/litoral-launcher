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
