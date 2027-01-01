import type { Plugin } from "vite";

/**
 * Production builds only run inside Tauri, where `ipc.ts` never touches the browser mocks
 * (`isTauri() ? real : mockBackend`). This swaps every `src/lib/mock*.ts` module for an inert stub in
 * `vite build`, so ~120 KB of fixtures are not shipped, parsed and kept in memory on low-end PCs.
 * `npm run dev` is untouched; set LITORAL_KEEP_MOCKS=1 to keep them in a build (browser review of a static build).
 */
const MOCK_FILE = /[\\/]src[\\/]lib[\\/]mock[A-Z]\w*\.ts$/;
const keep = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.LITORAL_KEEP_MOCKS === "1";
const EXPORT = /^export\s+(?:async\s+)?(?:function|const|let|class)\s+(\w+)/gm;

export function stubMocks(): Plugin {
  return {
    name: "litoral:stub-mocks",
    apply: "build",
    enforce: "pre",
    async load(id) {
      if (keep || !MOCK_FILE.test(id.split("?")[0] ?? id)) return null;
      const source = await this.fs.readFile(id.split("?")[0] ?? id, { encoding: "utf8" });
      const names = [...new Set([...source.matchAll(EXPORT)].map((m) => m[1]))];
      // A callable, constructible, indexable no-op: survives top-level `createMockX(...)` in ipc.ts.
      const lines = [
        "const inert = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.iterator ? function* () {} : k === Symbol.toPrimitive ? () => \"\" : inert), apply: () => inert, construct: () => inert });",
        ...names.map((n) => `export const ${n} = inert;`),
      ];
      return { code: lines.join("\n"), map: null };
    },
  };
}
