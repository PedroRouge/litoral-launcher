import assert from "node:assert/strict";
import test from "node:test";
import { featureOn, parseSanction, readNews, serverStore, versionBelow } from "../src/lib/server.ts";

test("reads a suspension and a ban from the server message", () => {
  assert.deepEqual(parseSanction("This account is suspended until 2026-12-30 18:00 UTC. Reason: spam"), { kind: "suspended", until: Date.UTC(2026, 11, 30, 18) / 1000, reason: "spam" });
  assert.deepEqual(parseSanction("This account is banned. Reason: not given"), { kind: "banned", until: null, reason: null });
});

test("compares launcher versions", () => {
  assert.equal(versionBelow("0.1.35", "0.1.36"), true);
  assert.equal(versionBelow("0.2.0", "0.1.36"), false);
  assert.equal(versionBelow("", "0.1.36"), false);
  assert.equal(versionBelow("0.1.35", null), false);
});

test("only account and launcher refusals change the state", () => {
  serverStore.failed("feature_disabled", "off");
  assert.equal(serverStore.get().sanction, null);
  serverStore.failed("launcher_outdated", "Update Litoral Launcher to version 0.2.0 or newer to use online features.");
  assert.equal(serverStore.get().refusedBelow, "0.2.0");
  serverStore.clear();
  assert.equal(serverStore.get().refusedBelow, null);
  assert.equal(featureOn(null, "voice"), true);
  assert.equal(readNews({ getItem: () => "{broken" }), null);
});

test("a corrected minimum version lifts the refusal", () => {
  const status = (minVersion) => ({ features: {}, minVersion, notice: null, newsRev: 0 });
  serverStore.running("0.1.35");
  serverStore.failed("launcher_outdated", "Update Litoral Launcher to version 0.2.0 or newer to use online features.");
  serverStore.status(status("0.2.0"));
  assert.equal(serverStore.get().refusedBelow, "0.2.0");
  serverStore.status(status("0.1.0"));
  assert.equal(serverStore.get().refusedBelow, null);
});
