import { defineWorkersConfig, readD1Migrations } from "@cloudflare/vitest-pool-workers/config";
import { generateKeyPairSync } from "node:crypto";
import path from "node:path";

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, "migrations"));
  // Throwaway key pair for signing tests; 2048 bits keeps the suite fast.
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  return {
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // The send-limit test makes many requests and passes 5 s on a loaded PC.
      testTimeout: 30_000,
      poolOptions: {
        workers: {
          singleWorker: true,
          wrangler: { configPath: "./wrangler.toml" },
          miniflare: { bindings: { TEST_MIGRATIONS: migrations, SETUP_CODE: "setup-secret-123", OPEN_REGISTRATION: "false", SUPABASE_URL: "https://sb.test", SUPABASE_SERVICE_KEY: "sb_secret_test", YGG_PRIVATE_KEY: keys.privateKey, YGG_PUBLIC_KEY: keys.publicKey } },
        },
      },
    },
  };
});
