import assert from "node:assert/strict";
import { test } from "node:test";
import { toRows } from "../src/lib/chat.ts";
import { channelSlug, communityBadge, isChannelName, pickChannel, pickCommunity, sortMembers } from "../src/lib/community.ts";

test("channel names are slugged like the server does", () => {
  assert.equal(channelSlug("  #Mundo  Nuevo "), "mundo-nuevo");
  assert.deepEqual(["año_2", "bases", "", "a/b", "<b>", "x".repeat(25)].map(isChannelName), [true, true, false, false, false, false]);
});

test("silenced communities do not count, invitations do", () => {
  const list = [{ id: 1, unread: 3, muted: false }, { id: 2, unread: 9, muted: true }];
  assert.equal(communityBadge(list, [{ id: 5 }]), 4);
});

test("the selection survives only while it still exists", () => {
  assert.equal(pickCommunity([{ id: 4 }, { id: 7 }], 7), 7);
  assert.equal(pickCommunity([{ id: 4 }], 7), 4);
  assert.equal(pickCommunity([], 7), null);
  assert.equal(pickChannel({ channels: [{ id: 1 }, { id: 2 }] }, 9), 1);
});

test("members: online, then offline, then invited", () => {
  const m = (username, online, invited = false) => ({ username, online, invited });
  assert.deepEqual(sortMembers([m("zed", false, true), m("bo", false), m("cat", true), m("abe", true)]).map((x) => x.username), ["abe", "cat", "bo", "zed"]);
});

test("in a channel two people never share a group", () => {
  const msg = (id, from) => ({ id, from, mine: false, kind: "text", createdAt: 1_700_000_000 + id, text: "x" });
  assert.deepEqual(toRows([msg(1, "a"), msg(2, "a"), msg(3, "b")]).map((r) => r.head), [true, false, true]);
});
