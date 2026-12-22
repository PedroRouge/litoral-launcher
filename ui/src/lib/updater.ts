/**
 * Updater adapter.
 * Inside Tauri it talks to `tauri-plugin-updater` (GitHub Releases `latest.json`, signed artifacts).
 * In a plain browser it runs a mock driven by `window.__mockUpdate` (or `sessionStorage.mockUpdate`),
 * so every state can be reviewed without the Rust side.
 */
import { isTauri } from "./ipc";

declare const __APP_VERSION__: string;

export interface UpdateInfo {
  version: string;
  /** Release notes (plain text, may be empty). */
  notes: string;
}

export interface UpdateHandle {
  info: UpdateInfo;
  /** Downloads the installer in the background. `progress` is 0..1, or null when the size is unknown. */
  download: (progress: (fraction: number | null) => void) => Promise<void>;
  /** Installs the downloaded update and restarts the app. */
  installAndRestart: () => Promise<void>;
}

/** Browser-only review hook. Everything is optional; with no config the mock reports "up to date". */
export interface MockUpdateConfig {
  version?: string;
  notes?: string;
  /** Report no update even if a version is set. */
  none?: boolean;
  /** The check itself fails (offline / no release yet). */
  checkFail?: boolean;
  /** The download fails: every time, or only the first time to review Retry. */
  downloadFail?: boolean | "once";
  checkMs?: number;
  downloadMs?: number;
}

declare global {
  interface Window {
    __mockUpdate?: MockUpdateConfig;
  }
}

const CHECK_TIMEOUT_MS = 15_000;

export async function appVersion(): Promise<string> {
  if (!isTauri()) return __APP_VERSION__;
  try {
    const { getVersion } = await import("@tauri-apps/api/app");
    return await getVersion();
  } catch {
    return __APP_VERSION__;
  }
}

export async function checkForUpdate(): Promise<UpdateHandle | null> {
  return isTauri() ? tauriCheck() : mockCheck();
}

/* ------------------------------------------------------------------ */
/* Tauri                                                               */
/* ------------------------------------------------------------------ */

async function tauriCheck(): Promise<UpdateHandle | null> {
  const { check } = await import("@tauri-apps/plugin-updater");
  const update = await check({ timeout: CHECK_TIMEOUT_MS });
  if (!update) return null;
  return {
    info: { version: update.version, notes: (update.body ?? "").trim() },
    download: async (progress) => {
      let total = 0;
      let received = 0;
      await update.download((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
          progress(total > 0 ? 0 : null);
        } else if (event.event === "Progress") {
          received += event.data.chunkLength;
          progress(total > 0 ? Math.min(1, received / total) : null);
        } else {
          progress(1);
        }
      });
    },
    installAndRestart: async () => {
      // On Windows the installer takes over and quits the app; relaunch covers other platforms.
      await update.install();
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    },
  };
}

/* ------------------------------------------------------------------ */
/* Browser mock                                                        */
/* ------------------------------------------------------------------ */

const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));
let mockDownloadAttempts = 0;

function mockConfig(): MockUpdateConfig {
  if (window.__mockUpdate) return window.__mockUpdate;
  try {
    return JSON.parse(window.sessionStorage.getItem("mockUpdate") ?? "{}") as MockUpdateConfig;
  } catch {
    return {};
  }
}

async function mockCheck(): Promise<UpdateHandle | null> {
  const cfg = mockConfig();
  await wait(cfg.checkMs ?? 900);
  if (cfg.checkFail) throw new Error("Could not fetch a valid release JSON from the remote");
  if (cfg.none || !cfg.version) return null;
  return {
    info: { version: cfg.version, notes: cfg.notes ?? "" },
    download: async (progress) => {
      const total = cfg.downloadMs ?? 3000;
      const steps = 30;
      progress(0);
      for (let i = 1; i <= steps; i++) {
        await wait(total / steps);
        progress(i / steps);
        if (i === Math.floor(steps * 0.6) && cfg.downloadFail) {
          mockDownloadAttempts += 1;
          if (cfg.downloadFail === true || mockDownloadAttempts === 1) throw new Error("Connection reset while downloading");
        }
      }
    },
    installAndRestart: async () => {
      await wait(600);
    },
  };
}
