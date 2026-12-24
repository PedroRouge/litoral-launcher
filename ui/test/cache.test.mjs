import assert from "node:assert/strict";
import { test } from "node:test";
import { createCache } from "../src/lib/cache.ts";

const storage = () => {
  const data = new Map();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) };
};
const detail = (id) => ({ id, name: `c${id}`, channels: [], members: [], voice: [{ id: 9, name: "general", members: [{ username: "ana", seconds: 5 }] }] });

test("what was seen survives a restart, without who was in voice", () => {
  const disk = storage();
  const first = createCache(disk);
  first.setOwner("s|ana");
  first.putInbox([{ id: 1 }], []);
  first.putDetail(detail(1));
  first.putSkin("data:skin");

  const next = createCache(disk);
  next.setOwner("s|ana");
  assert.deepEqual(next.communities(), [{ id: 1 }]);
  assert.deepEqual(next.detail(1).voice[0].members, []);
  assert.equal(next.skin(), "data:skin");
});

test("a community that is no longer mine is erased from disk", () => {
  const disk = storage();
  const cache = createCache(disk);
  cache.setOwner("s|ana");
  cache.putDetail(detail(1));
  cache.putDetail(detail(2));
  cache.putInbox([{ id: 2 }], []);
  assert.equal(cache.detail(1), null);
  assert.deepEqual(JSON.parse(disk.data.get("litoral.cache")).details.map((d) => d.id), [2]);
});

test("another account, or signing out, starts empty", () => {
  const disk = storage();
  const cache = createCache(disk);
  cache.setOwner("s|ana");
  cache.putDetail(detail(1));
  cache.putConversation("#1", { messages: [], reactions: [], files: true });
  cache.setOwner("s|beto");
  assert.equal(cache.detail(1), null);
  assert.equal(cache.conversation("#1"), null);
  cache.putSkin("x");
  cache.setOwner(null);
  assert.equal(disk.data.size, 0);
});

test("only the recent ones are kept, and messages never reach the disk", () => {
  const disk = storage();
  const cache = createCache(disk);
  cache.setOwner("s|ana");
  for (let id = 1; id <= 7; id++) cache.putDetail(detail(id));
  assert.deepEqual([1, 2, 3, 7].map((id) => !!cache.detail(id)), [false, false, true, true]);
  for (let id = 1; id <= 10; id++) cache.putConversation(`#${id}`, { messages: Array.from({ length: 150 }, (_, n) => ({ id: n, text: "secret-text" })), reactions: [], files: true });
  assert.equal(cache.conversation("#2"), null);
  assert.equal(cache.conversation("#10").messages.length, 100);
  assert.ok(!disk.data.get("litoral.cache").includes("secret-text"));
});

test("a broken or blocked storage only means asking the server", () => {
  const broken = createCache({ getItem: () => "{nope", setItem: () => { throw new Error("full"); }, removeItem: () => {} });
  broken.setOwner("s|ana");
  broken.putDetail(detail(1));
  assert.equal(broken.detail(1).id, 1);
});
