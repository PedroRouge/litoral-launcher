import assert from "node:assert/strict";
import { test } from "node:test";
import { LOG_PAGE, logKey, windowLines } from "../src/lib/logWindow.ts";

test("a line keeps its key when older lines are dropped from the front", () => {
  const lines = Array.from({ length: 6 }, (_, i) => ({ line: `l${i}` }));
  const before = lines.map(logKey);
  const after = lines.slice(2).map(logKey);
  assert.deepEqual(after, before.slice(2));
  assert.equal(new Set(before).size, lines.length, "keys are unique");
});

test("only the newest lines are drawn, the rest is counted", () => {
  const lines = Array.from({ length: 1200 }, (_, i) => i);
  const w = windowLines(lines, LOG_PAGE);
  assert.equal(w.shown.length, LOG_PAGE);
  assert.equal(w.hidden, 700);
  assert.equal(w.shown[w.shown.length - 1], 1199);
  assert.equal(windowLines([1, 2], LOG_PAGE).hidden, 0);
  assert.equal(windowLines(lines, 5000).shown, lines, "nothing to cut keeps the same array");
});
