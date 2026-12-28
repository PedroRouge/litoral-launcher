import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { generateKeyPairSync } from "node:crypto";
import path from "node:path";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, "migrations"));
  // Throwaway key pair for signing tests; 2048 bits keeps the suite fast.
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          // The static site next to the API, with the same routing as wrangler.toml ([assets] run_worker_first).
          assets: {
            directory: path.join(__dirname, "public"),
            binding: "ASSETS",
            routerConfig: { has_user_worker: true, static_routing: { user_worker: ["/v1/*", "/skins/*", "/textures/*", "/yggdrasil/*", "/cf/*", "/download", "/i/*"] } },
          },
          bindings: { TEST_MIGRATIONS: migrations, SETUP_CODE: "setup-secret-123", OPEN_REGISTRATION: "false", SUPABASE_URL: "https://sb.test", SUPABASE_SERVICE_KEY: "sb_secret_test", YGG_PRIVATE_KEY: keys.privateKey, YGG_PUBLIC_KEY: keys.publicKey, REPORT_SALT: "test-report-salt-0123456789" } },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // Every register and login pays for real PBKDF2 (util.ts), so tests that sign in many times take
      // several seconds on an idle PC and past 30 s on a loaded one. A timeout also breaks the isolated
      // storage of the tests that follow, so the margin is wide: it only matters when something hangs.
      testTimeout: 120_000,
      hookTimeout: 120_000,
      // The old `singleWorker: true`: one worker, the files one after another.
      fileParallelism: false,
      maxWorkers: 1,
      // The router returns some promises that already rejected with an ApiError (`return cf.proxy(...)` in an async
      // function), which the runtime reports as "unhandled" for one tick although index.ts turns them into the
      // JSON error response. Only that shape is filtered; any other unhandled error still fails the run.
      onUnhandledError(error) {
        const e = error as { status?: unknown; code?: unknown };
        if (typeof e.status === "number" && typeof e.code === "string") return false;
      },
    },
  };
});
