import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_FILE_BYTES, checkFile, formatDuration, formatSize, mergeMessages, peaks, pollDelay, reactionsByMessage, sortPeers, toRows } from "../src/lib/chat.ts";

const msg = (id, extra = {}) => ({ id, mine: false, kind: "text", createdAt: 1_700_000_000 + id, text: "x", ...extra });

test("files are checked before uploading", () => {
  assert.deepEqual(checkFile("Foto.JPG", 10), { mime: "image/jpeg" });
  assert.deepEqual(checkFile("virus.exe", 10), { problem: "bad_type" });
  assert.deepEqual(checkFile("sin-extension", 10), { problem: "bad_type" });
  assert.deepEqual(checkFile("a.png", 0), { problem: "empty_file" });
  assert.deepEqual(checkFile("a.zip", MAX_FILE_BYTES + 1), { problem: "too_large" });
});

test("merging keeps order, drops repeats and keeps the same list when nothing is new", () => {
  const cur = [msg(1), msg(3)];
  assert.equal(mergeMessages(cur, [msg(3)]), cur);
  assert.deepEqual(mergeMessages(cur, [msg(3), msg(2)]).map((m) => m.id), [1, 2, 3]);
});

test("messages group by author, five minutes, replies and days", () => {
  const rows = toRows([msg(1), msg(2), msg(3, { mine: true }), msg(4, { mine: true, createdAt: 1_700_000_900 }), msg(5, { mine: true, createdAt: 1_700_000_901, replyTo: 1 }), msg(6, { mine: true, createdAt: 1_700_200_000 })]);
  assert.deepEqual(rows.map((r) => r.head), [true, false, true, true, true, true]);
  assert.deepEqual(rows.map((r) => r.newDay), [true, false, false, false, false, true]);
});

test("reactions are counted per message and emoji", () => {
  const map = reactionsByMessage([{ messageId: 1, emoji: "a", mine: false }, { messageId: 1, emoji: "a", mine: true }, { messageId: 2, emoji: "b", mine: false }]);
  assert.deepEqual(map.get(1), [{ emoji: "a", count: 2, mine: true }]);
  assert.deepEqual(map.get(2), [{ emoji: "b", count: 1, mine: false }]);
});

test("polling slows down and unread friends come first", () => {
  assert.deepEqual([pollDelay(0), pollDelay(60_000), pollDelay(600_000)], [3000, 6000, 10000]);
  const peers = [{ username: "zoe", online: true }, { username: "ana", online: false }, { username: "bo", online: true }];
  assert.deepEqual(sortPeers(peers, { ana: 2 }).map((p) => p.username), ["ana", "bo", "zoe"]);
});

test("sizes, durations and waveform", () => {
  assert.deepEqual([formatSize(512), formatSize(2048), formatSize(3 * 1024 * 1024)], ["512 B", "2 KB", "3.0 MB"]);
  assert.equal(formatDuration(65.4), "1:05");
  assert.deepEqual(peaks(new Float32Array([0.1, -0.2, 0.4, 0.1]), 2), [0.5, 1]);
  assert.deepEqual(peaks(new Float32Array(4), 2), [0, 0]);
});
