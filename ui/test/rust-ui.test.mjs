import assert from "node:assert/strict";
import test from "node:test";
import {
  FIX_LABEL, defaultRustVersion, isJava, isRust, localized, needsLitoralAccount, originOf, rustBlockReason, rustExitAdvice,
  rustPanel, shortHash, supportHint, supportLabel,
} from "../src/lib/rust.ts";

const V = (mc, support = "native", caveat = null) => ({ mc, support, caveat });
const client = (over = {}) => ({
  id: "litoral-rust-client", name: "Litoral Rust Client", license: "GPL-3.0-or-later",
  homepage: "https://github.com/Mates-Labs/litoral-rust-client", sourceUrl: "https://github.com/Mates-Labs/litoral-rust-client",
  basedOn: "Pomme", tag: "v1", stability: "experimental", needsLitoralAccount: true, available: true, sizeBytes: 36e6,
  versions: [], notes: null, ...over,
});
const data = (over = {}) => ({
  catalog: { clients: [client()], source: "remote", stale: false, updated: "2026-12-24" },
  client: client(), versions: [V("26.3"), V("1.21.1", "untested")], status: { state: "notInstalled" }, ...over,
});

test("runtime helpers: no runtime means Java", () => {
  assert.equal(isRust({}), false);
  assert.equal(isJava({}), true);
  assert.equal(isRust({ runtime: "rust" }), true);
  assert.equal(isJava({ runtime: "rust" }), false);
});

test("support labels and hints exist in both languages", () => {
  for (const s of ["native", "translated", "untested"]) {
    assert.ok(supportLabel(s, true) && supportLabel(s, false) && supportHint(s, true) && supportHint(s, false));
  }
  assert.equal(supportLabel("native", true), "Nativa");
  assert.equal(supportLabel("translated", true), "Traducida");
  assert.equal(supportLabel("untested", true), "Sin probar");
});

test("localized picks the language and falls back to the other", () => {
  assert.equal(localized({ es: "hola", en: "hi" }, true), "hola");
  assert.equal(localized({ es: "", en: "hi" }, true), "hi");
  assert.equal(localized(null, true), "");
});

test("default version is the newest native one", () => {
  assert.equal(defaultRustVersion([V("26.2", "translated"), V("26.3"), V("1.21.1", "untested")]), "26.3");
  assert.equal(defaultRustVersion([V("1.21.1", "untested")]), "1.21.1");
  assert.equal(defaultRustVersion([]), "");
});

test("short hash keeps both ends and refuses what is not a hash", () => {
  assert.equal(shortHash("9F2C41A7D0B35E68C1F4A92B7D3E05186A4CF7E29B0D83A15C6E47F2B9A1D3C8"), "9f2c41a7\u2026d3c8");
  assert.equal(shortHash("nope"), null);
  assert.equal(shortHash(null), null);
});

test("origin names host and repository, https only", () => {
  assert.equal(originOf({ buildUrl: "https://github.com/Mates-Labs/litoral-rust-client/releases/download/v1/a.zip" }), "github.com/Mates-Labs/litoral-rust-client");
  assert.equal(originOf({ buildUrl: null, sourceUrl: "https://github.com/Mates-Labs/litoral-rust-client", homepage: "" }), "github.com/Mates-Labs/litoral-rust-client");
  assert.equal(originOf({ buildUrl: "http://evil.test/x", sourceUrl: null, homepage: "" }), null);
  assert.equal(originOf({ buildUrl: null, sourceUrl: null, homepage: "" }), null);
});

test("panel states: loading, error, empty, unavailable, unsupported, ready", () => {
  assert.deepEqual(rustPanel(null, null), { kind: "loading" });
  assert.deepEqual(rustPanel(null, "boom"), { kind: "error", message: "boom" });
  assert.equal(rustPanel(data({ client: null }), null).kind, "empty");
  assert.equal(rustPanel(data({ versions: [] }), null).kind, "empty");
  assert.equal(rustPanel(data({ status: { state: "unavailable" }, client: client({ available: false }) }), null).kind, "unavailable");
  assert.equal(rustPanel(data({ status: { state: "unsupported" } }), null).kind, "unsupported");
  const ok = rustPanel(data(), null);
  assert.equal(ok.kind, "ready");
  assert.equal(ok.installed, false);
  const inst = rustPanel(data({ status: { state: "installed", tag: "v1" } }), null);
  assert.deepEqual([inst.installed, inst.tag], [true, "v1"]);
});

test("the offline copy is flagged on the ready panel", () => {
  const off = rustPanel(data({ catalog: { clients: [client()], source: "cache", stale: true, updated: "x" } }), null);
  assert.deepEqual([off.stale, off.source], [true, "cache"]);
});

test("create is blocked, with a reason, until everything is in place", () => {
  const ready = rustPanel(data(), null);
  assert.equal(rustBlockReason(ready, true, "26.3", true), null);
  assert.match(rustBlockReason(ready, false, "26.3", true), /cuenta Litoral/);
  assert.match(rustBlockReason(ready, false, "26.3", false), /Litoral account/);
  assert.match(rustBlockReason(ready, true, "9.9", true), /versión/);
  for (const panel of [{ kind: "loading" }, { kind: "error", message: "x" }, { kind: "empty" }, { kind: "unavailable" }, { kind: "unsupported" }]) {
    for (const es of [true, false]) assert.ok(rustBlockReason(panel, true, "26.3", es), `${panel.kind} ${es}`);
  }
  assert.match(rustBlockReason({ kind: "unavailable" }, true, "", true), /todavía no está publicado/);
});

test("exit advice only for Rust codes, with an action each", () => {
  assert.equal(rustExitAdvice(undefined), null);
  assert.equal(rustExitAdvice("java_oom"), null);
  for (const code of ["rust_no_vulkan", "rust_missing_library", "rust_early_exit", "rust_crashed"]) {
    const a = rustExitAdvice(code);
    assert.equal(a.code, code);
    assert.ok(a.fixes.length > 0);
    for (const f of a.fixes) assert.ok(FIX_LABEL[f][0] && FIX_LABEL[f][1]);
  }
  assert.ok(rustExitAdvice("rust_missing_library", true).fixes.includes("vcredist"));
  assert.ok(rustExitAdvice("rust_early_exit").fixes.includes("retry"));
  assert.ok(rustExitAdvice("rust_missing_library", true).fixes.includes("reinstall"));
  assert.ok(rustExitAdvice("rust_missing_binary").fixes.includes("reinstall"));
  assert.ok(rustExitAdvice("rust_hash_mismatch").fixes.includes("reinstall"));
  assert.ok(rustExitAdvice("rust_zip_unsafe").fixes.includes("reinstall"));
  assert.ok(rustExitAdvice("rust_spawn_failed").fixes.includes("reinstall"));
  assert.ok(rustExitAdvice("rust_no_vulkan").fixes.includes("retry"));
  assert.ok(rustExitAdvice("rust_no_vulkan").fixes.includes("vulkan"));
});

test("account refusal code", () => {
  assert.equal(needsLitoralAccount("rust_needs_litoral_account"), true);
  assert.equal(needsLitoralAccount("rust_crashed"), false);
  assert.equal(needsLitoralAccount(null), false);
});

test("every Rust exit reason has its own actions (none falls to the Java help block)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/lib/types.ts", import.meta.url), "utf8");
  const block = src.slice(src.indexOf("export type RustExitReason"));
  const reasons = [...block.slice(0, block.indexOf(";")).matchAll(/"(rust_[a-z_]+)"/g)].map((m) => m[1]);
  assert.ok(reasons.length >= 6);
  for (const r of reasons) assert.ok(rustExitAdvice(r), `${r} has no advice`);
});

test("a known Rust code keeps its own text and never glues the raw backend detail to it", async () => {
  const { codeText } = await import("../src/lib/errorText.ts");
  for (const es of [false, true]) {
    assert.equal(codeText("rust_spawn_failed", "os error 193", es), codeText("rust_spawn_failed", "", es));
    assert.ok(!codeText("rust_spawn_failed", "os error 193", es).includes("("));
  }
});
