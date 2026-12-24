import assert from "node:assert/strict";
import { test } from "node:test";
import { activityText } from "../src/lib/activity.ts";

test("a running game is shown in the viewer's language", () => {
  assert.equal(activityText("Jugando ATM10", "en"), "Playing ATM10");
  assert.equal(activityText("Jugando ATM10", "es"), "Jugando ATM10");
});

test("any other text stays as it came", () => {
  assert.equal(activityText("Building a castle", "en"), "Building a castle");
  assert.equal(activityText("Jugando", "en"), "Jugando");
});
