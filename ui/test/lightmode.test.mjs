import assert from "node:assert/strict";
import { test } from "node:test";
import { PRESENCE_MS, detectWeakDevice, resolveLightMode, scaleMs } from "../src/lib/lightMode.ts";

const store = (v) => ({ getItem: () => v });

test("2 GB or 2 cores counts as weak; unknown does not", () => {
  assert.equal(detectWeakDevice({ deviceMemory: 2, hardwareConcurrency: 8 }), true);
  assert.equal(detectWeakDevice({ deviceMemory: 8, hardwareConcurrency: 2 }), true);
  assert.equal(detectWeakDevice({ deviceMemory: 4, hardwareConcurrency: 8 }), true);
  assert.equal(detectWeakDevice({ deviceMemory: 8, hardwareConcurrency: 4 }), false);
  assert.equal(detectWeakDevice({ deviceMemory: 8, hardwareConcurrency: 8 }), false);
  assert.equal(detectWeakDevice({}), false);
  assert.equal(detectWeakDevice(undefined), false);
});

test("the saved choice beats the hardware guess", () => {
  const weak = { deviceMemory: 1, hardwareConcurrency: 1 };
  assert.equal(resolveLightMode(store("0"), weak), false);
  assert.equal(resolveLightMode(store("1"), { deviceMemory: 16 }), true);
  assert.equal(resolveLightMode(store(null), weak), true);
  assert.equal(resolveLightMode({ getItem: () => { throw new Error("blocked"); } }, weak), true);
});

test("polling stretches x3 only in light mode", () => {
  assert.equal(scaleMs(20_000, false), 20_000);
  assert.equal(scaleMs(20_000, true), 60_000);
});

test("presence ping stays under the server's 200 s window and is not a scaled poll", () => {
  assert.ok(PRESENCE_MS <= 120_000);
  assert.ok(PRESENCE_MS < 150_000);
});
