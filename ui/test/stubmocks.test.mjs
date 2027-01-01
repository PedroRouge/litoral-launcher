import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { stubMocks } from "../vite.stub-mocks.ts";

const ctx = { fs: { readFile: (p, o) => readFile(p, o.encoding) } };
const load = (id) => stubMocks().load.call(ctx, id);
const lib = (name) => fileURLToPath(new URL(`../src/lib/${name}`, import.meta.url));

test("production builds replace a mock module by a stub that exports the same names", async () => {
  const out = await load(lib("mockCf.ts"));
  assert.match(out.code, /export const createMockCf = inert;/);
  assert.match(out.code, /export const MOCK_PAGE_SIZE = inert;/);
  assert.ok(!out.code.includes("Downloading"), "no fixture text survives");
});

test("the stub is callable, constructible and indexable, so top-level createMockX() in ipc.ts cannot throw", async () => {
  const { code } = await load(lib("mockChat.ts"));
  const mod = await import(`data:text/javascript,${encodeURIComponent(code)}`);
  assert.doesNotThrow(() => mod.mockChat.a.b().c);
  assert.deepEqual([...mod.mockChat], []);
});

test("real modules are untouched", async () => {
  assert.equal(await load(lib("ipc.ts")), null);
  assert.equal(await load(lib("mockNotAFile.txt")), null);
});
