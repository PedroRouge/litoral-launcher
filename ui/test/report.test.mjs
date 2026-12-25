import assert from "node:assert/strict";
import test from "node:test";
import { codeText, libraryCommand, VULKAN_COMMAND } from "../src/lib/errorText.ts";
import { createMockReport } from "../src/lib/mockReport.ts";
import { rustExitAdvice } from "../src/lib/rust.ts";

const store = new Map();
globalThis.window = { sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) } };
const make = () => createMockReport({ delay: async () => {} });
const args = { scope: { kind: "instance", id: "a" }, reason: "rust_no_vulkan", exitCode: 4 };

test("every report and Linux error code has a text in both languages", () => {
  for (const code of [
    "report_consent_required", "report_draft_expired", "report_too_large", "report_unsafe",
    "report_offline", "report_rate_limited", "report_disabled", "report_server_error",
    "rust_glibc_too_old", "rust_no_display", "rust_no_vulkan", "rust_missing_library", "rust_spawn_failed",
  ]) {
    for (const es of [true, false]) assert.ok(codeText(code, "", es), `${code} ${es ? "es" : "en"}`);
  }
});

test("Vulkan and library texts name the command of the distribution", () => {
  for (const [family, cmd] of Object.entries(VULKAN_COMMAND)) {
    assert.ok(codeText("rust_no_vulkan", `distro=${family}`, false).includes(cmd), family);
    assert.ok(codeText("rust_no_vulkan", `distro=${family}`, true).includes(cmd), family);
  }
  assert.doesNotMatch(codeText("rust_no_vulkan", "distro=other", false), /sudo/);
  assert.match(codeText("rust_no_vulkan", "", true), /driver de video/);
  assert.equal(libraryCommand("libasound.so.2", "debian"), "sudo apt install libasound2");
  assert.equal(libraryCommand("libasound.so.2", "arch"), "sudo pacman -S alsa-lib");
  assert.equal(libraryCommand("libnope.so", "debian"), "");
  assert.match(codeText("rust_missing_library", "distro=fedora lib=libxkbcommon.so.0", false), /libxkbcommon\.so\.0.*sudo dnf install libxkbcommon/);
  assert.match(codeText("rust_missing_library", "", false, true), /Visual C\+\+/);
  assert.match(codeText("rust_glibc_too_old", "need=GLIBC_2.38", true), /glibc 2\.35/);
  assert.doesNotMatch(codeText("rust_glibc_too_old", "need=GLIBC_2.38", false), /2\.38/);
  assert.match(codeText("rust_spawn_failed", "reason=noexec", false), /noexec/);
  assert.match(codeText("report_rate_limited", "retry_after=1800", true), /30 min/);
});

test("fixes depend on the system", () => {
  assert.ok(rustExitAdvice("rust_missing_library", true).fixes.includes("vcredist"));
  assert.ok(!rustExitAdvice("rust_missing_library", false).fixes.includes("vcredist"));
  assert.ok(rustExitAdvice("rust_glibc_too_old", false).fixes.includes("distro-help"));
  assert.ok(!rustExitAdvice("rust_glibc_too_old", true).fixes.includes("distro-help"));
  assert.ok(rustExitAdvice("rust_crashed", true).fixes.includes("report"));
  assert.equal(rustExitAdvice("not_rust", true), null);
});

test("mock report: preview, consent, sending and erasing", async () => {
  store.clear();
  const r = make();
  const p = await r.preview(args);
  assert.equal(p.sections[0].name, "system");
  assert.ok(p.sections.length >= 2 && p.maxBytes === 65536);
  await assert.rejects(r.send({ draftId: p.draftId, include: ["game_log"], consent: false }), /report_consent_required/);
  await assert.rejects(r.send({ draftId: "nope", include: [], consent: true }), /report_draft_expired/);
  await assert.rejects(r.send({ draftId: p.draftId, include: [], comment: "x".repeat(501), consent: true }), /report_too_large/);
  const text = await r.text(p.draftId, ["game_log"], "hi");
  assert.match(text, /=== system ===[\s\S]*=== game_log ===[\s\S]*=== comment ===\nhi/);
  assert.doesNotMatch(text, /launcher_log/);
  const receipt = await r.send({ draftId: p.draftId, include: ["game_log"], comment: "hi", consent: true });
  assert.match(receipt.code, /^LR-[0-9A-Z]{8}$/);
  assert.equal(receipt.canErase, true);
  assert.ok(!("eraseKey" in receipt));
  assert.equal((await r.list()).length, 1);
  await assert.rejects(r.send({ draftId: p.draftId, include: [], consent: true }), /report_draft_expired/, "a sent draft is gone");
  await r.erase(receipt.code);
  assert.equal((await r.list()).length, 0);
});

test("mock report flags", async () => {
  const cases = { offline: /report_offline/, rate: /report_rate_limited: retry_after=1800/, big: /report_too_large/, secret: /report_unsafe/ };
  for (const [flag, re] of Object.entries(cases)) {
    store.set("mockReport", flag);
    const r = make();
    const p = await r.preview(args);
    await assert.rejects(r.send({ draftId: p.draftId, include: [], consent: true }), re, flag);
    assert.equal((await r.list()).length, 0);
  }
  store.delete("mockReport");
});

test("X11 libraries get a command per family", () => {
  assert.equal(libraryCommand("libX11", "debian"), "sudo apt install libx11-6 libxcursor1 libxi6 libxrandr2 libxkbcommon-x11-0");
  assert.equal(libraryCommand("libX11", "arch"), "sudo pacman -S libx11 libxcursor libxi libxrandr libxkbcommon-x11");
  assert.match(codeText("rust_missing_library", "distro=suse lib=libX11", false), /zypper install libX11-6/);
});
