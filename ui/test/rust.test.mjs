import assert from "node:assert/strict";
import test from "node:test";
import { codeText } from "../src/lib/errorText.ts";
import { createMockRust } from "../src/lib/mockRust.ts";

const store = new Map();
globalThis.window = { sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) } };

const make = () => {
  const events = [];
  const rust = createMockRust({
    delay: async () => {},
    emit: (_e, p) => events.push(p),
    begin: () => async () => {},
  });
  return { rust, events };
};

test("every code the Rust side can report has a text in both languages", () => {
  const codes = [
    "rust_needs_litoral_account", "rust_instance_has_no_mods", "rust_not_published", "rust_unsupported_platform",
    "rust_hash_mismatch", "rust_catalog_invalid", "rust_catalog_unreachable", "rust_unknown_client", "rust_version_unavailable",
    "rust_not_installed", "rust_install_busy", "rust_zip_unsafe", "rust_download_too_large", "rust_missing_binary",
    "rust_spawn_failed", "rust_auth_server_invalid", "rust_account_invalid", "rust_no_vulkan", "rust_missing_library",
    "rust_early_exit", "rust_crashed", "rust_client_in_use", "rust_unsafe_path", "rust_assets_download_failed",
  ];
  for (const code of codes) {
    for (const es of [true, false]) assert.ok(codeText(code, "detail", es), `${code} ${es ? "es" : "en"}`);
  }
  assert.match(codeText("rust_needs_litoral_account", "", true), /cuenta Litoral/);
});

test("the mock catalog lists native, translated and untested versions", async () => {
  store.clear();
  const { rust } = make();
  const cat = await rust.catalog();
  assert.equal(cat.source, "remote");
  const kinds = new Set(cat.clients[0].versions.map((v) => v.support));
  assert.deepEqual([...kinds].sort(), ["native", "translated", "untested"]);
  assert.ok(cat.clients[0].versions.some((v) => v.caveat?.es && v.caveat?.en));
});

test("mockRust states: empty, offline, embedded, unavailable, fail", async () => {
  const { rust } = make();
  store.set("mockRust", "empty");
  assert.equal((await rust.catalog()).clients[0].versions.length, 0);
  store.set("mockRust", "offline");
  const off = await rust.catalog();
  assert.deepEqual([off.source, off.stale], ["cache", true]);
  await assert.rejects(rust.catalog(true), /rust_catalog_unreachable/);
  store.set("mockRust", "embedded");
  assert.equal((await rust.catalog()).source, "embedded");
  store.set("mockRust", "unavailable");
  assert.deepEqual(await rust.status("litoral-rust-client"), { state: "unavailable" });
  await assert.rejects(rust.install("litoral-rust-client"), /rust_not_published/);
  store.set("mockRust", "fail");
  await assert.rejects(rust.catalog(), /rust_catalog_unreachable/);
  await assert.rejects(rust.status("nope"), /rust_unknown_client/);
});

test("the mock install reports monotonic progress and ends installed", async () => {
  store.clear();
  const { rust, events } = make();
  assert.deepEqual(await rust.status("litoral-rust-client"), { state: "notInstalled" });
  const done = await rust.install("litoral-rust-client");
  assert.equal(done.state, "installed");
  assert.equal(events.at(-1).phase, "done");
  assert.deepEqual(events.map((e) => e.progress), [...events.map((e) => e.progress)].sort((a, b) => a - b));
  assert.deepEqual(await rust.status("litoral-rust-client"), done);
});

test("the mock install can fail on a hash", async () => {
  store.clear();
  store.set("mockRust", "hash");
  const { rust } = make();
  await assert.rejects(rust.install("litoral-rust-client"), /rust_hash_mismatch/);
  assert.deepEqual(await rust.status("litoral-rust-client"), { state: "notInstalled" });
});

test("game exit reasons come from mockRustExit", () => {
  store.clear();
  const { rust } = make();
  assert.equal(rust.exitReason(), undefined);
  store.set("mockRustExit", "vulkan");
  assert.equal(rust.exitReason(), "rust_no_vulkan");
});

test("reinstall installs again, and is refused while a game uses the client", async () => {
  store.clear();
  const { rust, events } = make();
  await rust.install("litoral-rust-client");
  const first = events.length;
  const again = await rust.reinstall("litoral-rust-client");
  assert.equal(again.state, "installed");
  assert.ok(events.length > first, "a reinstall reports progress again");
  await assert.rejects(rust.reinstall("litoral-rust-client", true), /rust_client_in_use/);
  store.set("mockRust", "hash");
  await assert.rejects(rust.reinstall("litoral-rust-client"), /rust_hash_mismatch/);
});
