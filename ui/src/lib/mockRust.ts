/**
 * Browser preview of the Rust client: its catalog, versions and install.
 * `sessionStorage.mockRust` picks a state (comma separated):
 *   empty        catalog without versions (nothing to pick)
 *   offline      the catalog could not be refreshed: saved copy, `stale: true`
 *   embedded     only the list built into the launcher (offline with nothing saved)
 *   unavailable  nothing published yet (the real state today)
 *   unsupported  no build for this system
 *   fail         the catalog request fails (`rust_catalog_unreachable`)
 *   hash         the install ends with `rust_hash_mismatch`
 *   slow         the download takes about 12 s instead of 3 s
 * Game exits (`sessionStorage.mockRustExit`): `vulkan`, `library`, `library-linux`, `early`, `crashed`, `assets`, `glibc`, `display`, `noexec` (game exits; the Linux ones carry `GameExit.detail`) and
 * `binary`, `hash`, `zip`, `spawn` (Play refuses before the game starts).
 * Without a Litoral account (`online` false) a Rust instance refuses to start with `rust_needs_litoral_account`.
 */
import type { RustCatalog, RustClientInfo, RustInstallProgress, RustInstallStatus, RustVersion } from "./types";

const MB = 1024 * 1024;
const flags = (): string[] => (window.sessionStorage.getItem("mockRust") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const has = (f: string): boolean => flags().includes(f);

const V = (mc: string, support: RustVersion["support"], caveat: RustVersion["caveat"] = null): RustVersion => ({ mc, support, caveat });

const CLIENT: RustClientInfo = {
  id: "litoral-rust-client",
  name: "Litoral Rust Client",
  license: "GPL-3.0-or-later",
  homepage: "https://github.com/Mates-Labs/litoral-rust-client",
  sourceUrl: "https://github.com/Mates-Labs/litoral-rust-client",
  basedOn: "Pomme (PommeMC/Client)",
  tag: "v0.2.16-litoral.1",
  stability: "experimental",
  needsLitoralAccount: true,
  available: true,
  sizeBytes: 36 * MB,
  sha256: "9f2c41a7d0b35e68c1f4a92b7d3e05186a4cf7e29b0d83a15c6e47f2b9a1d3c8",
  buildUrl: "https://github.com/Mates-Labs/litoral-rust-client/releases/download/v0.2.16-litoral.1/litoral-rust-client-windows-x86_64.zip",
  versions: [
    V("26.3", "native"),
    V("26.4", "untested", {
      es: "Sin probar: no hubo servidor de prueba para esta versión.",
      en: "Untested: no test server was available for this version.",
    }),
    V("26.2", "untested", {
      es: "Sin probar: no hubo servidor de prueba para esta versión.",
      en: "Untested: no test server was available for this version.",
    }),
    V("26.1.2", "untested", {
      es: "Sin probar: no hubo servidor de prueba para esta versión.",
      en: "Untested: no test server was available for this version.",
    }),
    V("26.1.1", "untested", {
      es: "Sin probar: no hubo servidor de prueba para esta versión.",
      en: "Untested: no test server was available for this version.",
    }),
    V("26.1", "untested", {
      es: "Sin probar: no hubo servidor de prueba para esta versión.",
      en: "Untested: no test server was available for this version.",
    }),
    V("1.21.11", "translated"),
    V("1.21.10", "translated", {
      es: "Verificada. En una corrida falló una vez al colocar un bloque a los ~5 min; no se repitió.",
      en: "Verified. In one run a block placement failed once at ~5 min; it did not repeat.",
    }),
    V("1.21.9", "untested", {
      es: "Sin probar: mismo protocolo (773) que 1.21.10, no probada por separado.",
      en: "Untested: same protocol (773) as 1.21.10, not tested separately.",
    }),
    V("1.21.8", "translated"),
    V("1.21.7", "untested", {
      es: "Sin probar: mismo protocolo (772) que 1.21.8, no probada por separado.",
      en: "Untested: same protocol (772) as 1.21.8, not tested separately.",
    }),
    V("1.21.6", "translated"),
    V("1.21.5", "translated"),
    V("1.21.4", "translated"),
    V("1.21.3", "translated"),
    V("1.21.2", "untested", {
      es: "Sin probar: mismo protocolo (768) que 1.21.3, no probada por separado.",
      en: "Untested: same protocol (768) as 1.21.3, not tested separately.",
    }),
    V("1.21.1", "translated"),
    V("1.21", "untested", {
      es: "Sin probar: mismo protocolo (767) que 1.21.1, no probada por separado.",
      en: "Untested: same protocol (767) as 1.21.1, not tested separately.",
    }),
    V("1.20.6", "translated"),
    V("1.20.5", "untested", {
      es: "Sin probar: mismo protocolo (766) que 1.20.6, no probada por separado.",
      en: "Untested: same protocol (766) as 1.20.6, not tested separately.",
    }),
    V("1.20.4", "translated"),
    V("1.20.3", "untested", {
      es: "Sin probar: mismo protocolo (765) que 1.20.4, no probada por separado.",
      en: "Untested: same protocol (765) as 1.20.4, not tested separately.",
    }),
    V("1.20.2", "translated"),
    V("1.20.1", "translated"),
    V("1.20", "untested", {
      es: "Sin probar: mismo protocolo (763) que 1.20.1, no probada por separado.",
      en: "Untested: same protocol (763) as 1.20.1, not tested separately.",
    }),
  ],
  notes: {
    es: "Experimental. Cliente de Minecraft reescrito en Rust, basado en Pomme (GPL-3.0). Sin mods. Solo servidores Litoral y partidas LAN.",
    en: "Experimental. Minecraft client rewritten in Rust, based on Pomme (GPL-3.0). No mods. Litoral servers and LAN games only.",
  },
};

interface Host {
  delay: (ms: number) => Promise<void>;
  emit: (event: string, payload: RustInstallProgress) => void;
  /** Starts a cancellable install and returns the step that waits and throws once cancelled. */
  begin: () => (ms: number) => Promise<void>;
}

export function createMockRust(host: Host) {
  let installed: string | null = null;

  const client = (): RustClientInfo => ({
    ...structuredClone(CLIENT),
    available: !has("unavailable") && !has("unsupported"),
    sizeBytes: has("unavailable") || has("unsupported") ? null : CLIENT.sizeBytes,
    sha256: has("unavailable") || has("unsupported") ? null : CLIENT.sha256,
    buildUrl: has("unavailable") || has("unsupported") ? null : CLIENT.buildUrl,
    versions: has("empty") ? [] : structuredClone(CLIENT.versions),
  });

  const status = (): RustInstallStatus => {
    if (has("unavailable")) return { state: "unavailable" };
    if (has("unsupported")) return { state: "unsupported" };
    return installed ? { state: "installed", tag: installed } : { state: "notInstalled" };
  };

  const run = async (id: string, force: boolean): Promise<RustInstallStatus> => {
      const now = status();
      if (now.state === "unavailable") throw new Error("rust_not_published: Litoral Rust Client has no build published yet");
      if (now.state === "unsupported") throw new Error("rust_unsupported_platform: Litoral Rust Client has no build for this system");
      if (now.state === "installed" && !force) return now;
      const step = host.begin();
      const total = CLIENT.sizeBytes ?? 36 * MB;
      const emit = (phase: RustInstallProgress["phase"], received: number, progress: number, message: string) =>
        host.emit("rust-install-progress", { client: id, phase, received, total, progress, message });
      const ticks = 12;
      const wait = has("slow") ? 1000 : 250;
      for (let i = 1; i <= ticks; i++) {
        await step(wait);
        emit("download", Math.round((total * i) / ticks), 0.85 * (i / ticks), "Downloading the Rust client");
      }
      await step(300);
      if (has("hash")) throw new Error("rust_hash_mismatch: the downloaded file is not the one the catalog pins");
      emit("verify", total, 0.9, "Verifying the Rust client");
      await step(300);
      emit("extract", total, 0.99, "Unpacking the Rust client");
      await step(400);
      installed = CLIENT.tag;
      emit("done", total, 1, "Rust client ready");
      return status();
    }

  return {
    catalog: async (refresh?: boolean): Promise<RustCatalog> => {
      await host.delay(450);
      if (has("fail")) throw new Error("rust_catalog_unreachable: could not reach the catalog");
      if (refresh && has("offline")) throw new Error("rust_catalog_unreachable: could not reach the catalog");
      return {
        clients: [client()],
        source: has("embedded") ? "embedded" : has("offline") ? "cache" : "remote",
        stale: has("offline"),
        updated: "2026-12-24",
      };
    },
    listVersions: async (id: string): Promise<RustVersion[]> => {
      await host.delay(200);
      if (id !== CLIENT.id) throw new Error(`rust_unknown_client: no client named ${id}`);
      return client().versions;
    },
    status: async (id: string): Promise<RustInstallStatus> => {
      await host.delay(120);
      if (id !== CLIENT.id) throw new Error(`rust_unknown_client: no client named ${id}`);
      return status();
    },
    install: (id: string): Promise<RustInstallStatus> => run(id, false),
    /** `inUse`: a game with this client is running; the real backend refuses then. */
    reinstall: (id: string, inUse = false): Promise<RustInstallStatus> => {
      if (inUse) return Promise.reject(new Error("rust_client_in_use: a game is running with this client; close it first"));
      return run(id, true);
    },
    /** The reason of the game exit the mock should report (Rust instances only). */
    exitReason: (): string | undefined => {
      const code = window.sessionStorage.getItem("mockRustExit");
      return code ? ({ vulkan: "rust_no_vulkan", library: "rust_missing_library", early: "rust_early_exit", "library-linux": "rust_missing_library", crashed: "rust_crashed", assets: "rust_assets_download_failed", glibc: "rust_glibc_too_old", display: "rust_no_display", noexec: "rust_spawn_failed" } as Record<string, string>)[code] : undefined;
    },
    /** `GameExit.detail` for each failure, as a Linux backend would send it (`sessionStorage.mockRustDistro` picks the family, default debian). */
    exitDetail: (reason: string): string | undefined => {
      const linux = !/win/i.test(navigator.platform || "");
      if (!linux) return reason === "rust_glibc_too_old" ? "need=GLIBC_2.38" : undefined;
      const distro = window.sessionStorage.getItem("mockRustDistro") || "debian";
      const lib = window.sessionStorage.getItem("mockRustExit") === "library-linux" ? " lib=libasound.so.2" : "";
      return ({
        rust_no_vulkan: `distro=${distro}`,
        rust_missing_library: lib ? `distro=${distro}${lib}` : undefined,
        rust_glibc_too_old: "need=GLIBC_2.38",
        rust_spawn_failed: window.sessionStorage.getItem("mockRustExit") === "noexec" ? "reason=noexec" : undefined,
      } as Record<string, string | undefined>)[reason];
    },
    /** The error `play` rejects with before launching, when the flag asks for one of the start-up failures. */
    startError: (): string | undefined => {
      const code = window.sessionStorage.getItem("mockRustExit");
      const all: Record<string, string> = {
        binary: "rust_missing_binary: the Rust client binary is missing",
        hash: "rust_hash_mismatch: the downloaded client does not match its hash",
        zip: "rust_zip_unsafe: the client archive has unsafe paths",
        spawn: "rust_spawn_failed: the client could not be started",
      };
      return code ? all[code] : undefined;
    },
    /** Exit code the real client reports for each failure: panic 101, missing DLL 0xC0000135, no renderer 4, fatal 1. */
    exitCode: (reason: string): number => ({ rust_crashed: 101, rust_missing_library: 0xc0000135, rust_no_vulkan: 4 } as Record<string, number>)[reason] ?? 1,
    /** Log lines of a client that ends badly (what the real one prints before it dies). */
    failureLines: (reason: string): string[] => ({
      rust_no_vulkan: ["wgpu: no suitable Vulkan adapter found", "Error: this device does not support Vulkan"],
      rust_missing_library: ["error: could not load VCRUNTIME140_1.dll (the specified module was not found)"],
      rust_early_exit: ["Reading the client config"],
      rust_assets_download_failed: ["Assets: 12 files could not be downloaded (connection reset)"],
      rust_glibc_too_old: ["./litoral-rust-client: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38' not found"],
      rust_no_display: ["neither WAYLAND_DISPLAY nor WAYLAND_SOCKET nor DISPLAY is set."],
      rust_crashed: ["thread 'main' panicked at 'index out of bounds'", "note: run with RUST_BACKTRACE=1"],
    } as Record<string, string[]>)[reason] ?? [],
    reset: (): void => {
      installed = null;
    },
  };
}
