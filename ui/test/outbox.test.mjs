import assert from "node:assert/strict";
import { test } from "node:test";
import { applyReactions, asMessage, createOutbox, isFinalError, isShown } from "../src/lib/outbox.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));
const text = (t) => ({ text: t, replyTo: null, file: null });
/** A send that finishes when the test says so. */
function gate() {
  let done, fail;
  const promise = new Promise((ok, ko) => { done = ok; fail = ko; });
  return { done, fail, deliver: () => promise };
}

test("a message is there at once and leaves when the server shows it, without repeating", async () => {
  const box = createOutbox();
  const g = gate();
  const id = box.post("ana", text("hola"), g.deliver);
  const [pending] = box.snapshot().messages;
  assert.deepEqual([pending.status, asMessage(pending).text, pending.tempId < 0], ["sending", "hola", true]);
  // The poll can bring it before the send answers: it is matched by the client id.
  const server = [{ id: 5, mine: true, kind: "text", createdAt: 1, text: "hola", clientId: id }];
  assert.equal(isShown(pending, server), true);
  box.settle("ana", server);
  assert.equal(box.snapshot().messages.length, 0);
  g.done(5);
  await tick();
  assert.equal(box.snapshot().messages.length, 0);
});

test("without an echoed id, the server id is what matches", async () => {
  const box = createOutbox();
  box.post("ana", text("hola"), async () => 7);
  await tick();
  box.settle("ana", [{ id: 6 }]);
  assert.equal(box.snapshot().messages.length, 1);
  box.settle("ana", [{ id: 7 }]);
  assert.equal(box.snapshot().messages.length, 0);
});

test("one conversation sends in order, another does not wait", async () => {
  const box = createOutbox();
  const first = gate();
  const sent = [];
  box.post("ana", text("1"), first.deliver);
  box.post("ana", text("2"), async () => (sent.push("2"), 2));
  box.post("bo", text("3"), async () => (sent.push("3"), 3));
  await tick();
  assert.deepEqual(sent, ["3"]);
  first.done(1);
  await tick();
  assert.deepEqual(sent, ["3", "2"]);
});

test("a failed message keeps its text, retries as a retry with the same id and can be discarded", async () => {
  const box = createOutbox();
  const tries = [];
  let fail = true;
  const deliver = async (m, { retry }) => {
    tries.push([m.clientId, retry]);
    if (fail) throw new Error("auth_server: offline");
    return 9;
  };
  const id = box.post("ana", text("hola"), deliver);
  await tick();
  assert.deepEqual([box.snapshot().messages[0].status, box.snapshot().messages[0].text, box.hasUnsent()], ["failed", "hola", true]);
  fail = false;
  box.retry(id);
  await tick();
  assert.deepEqual(tries, [[id, false], [id, true]]);
  assert.deepEqual([box.snapshot().messages[0].status, box.hasUnsent()], ["sent", false]);
  box.discard(id);
  assert.equal(box.snapshot().messages.length, 0);
});

test("losing access does not keep the window awake", async () => {
  const box = createOutbox();
  box.post("#4", text("hola"), async () => { throw new Error("channel_gone: no"); });
  await tick();
  assert.equal(box.hasUnsent(), false);
  // What the app really throws: the code apart from the words.
  assert.equal(isFinalError(Object.assign(new Error("no"), { code: "not_friends" })), true);
  assert.equal(isFinalError(Object.assign(new Error("no"), { code: "auth_server" })), false);
});

test("reactions show at once, stay until a later poll and fall back when refused", async () => {
  let now = 10;
  const box = createOutbox(() => now);
  box.react("ana", 1, "a", true, async () => {});
  assert.deepEqual(applyReactions([], box.snapshot().reactions), [{ messageId: 1, emoji: "a", mine: true }]);
  await tick();
  box.settleReactions("ana", 9);
  assert.equal(box.snapshot().reactions.length, 1);
  box.settleReactions("ana", 11);
  assert.equal(box.snapshot().reactions.length, 0);

  box.react("ana", 1, "a", false, async () => { throw new Error("auth_rate_limited: slow"); });
  const mine = [{ messageId: 1, emoji: "a", mine: true }];
  assert.deepEqual(applyReactions(mine, box.snapshot().reactions), []);
  await tick();
  assert.deepEqual(applyReactions(mine, box.snapshot().reactions), mine);
  box.dropReaction(box.snapshot().reactions[0].opId);
  assert.equal(box.snapshot().reactions.length, 0);
});
