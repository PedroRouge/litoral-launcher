import type { D1Migration } from "@cloudflare/vitest-plugin";
import type { Env as WorkerEnv } from "../src/util";

// The `env` of "cloudflare:test" is the global Cloudflare.Env: give it the bindings of the Worker plus the test-only one.
declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
