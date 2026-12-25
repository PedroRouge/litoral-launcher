/**
 * Pure rules of the Rust client UI (no React, no IPC): what each state means for the player.
 * Kept apart so `test/rust-ui.test.mjs` can check them without a browser.
 */
import type {
  Instance,
  LocalizedText,
  RustCatalog,
  RustClientInfo,
  RustInstallStatus,
  RustSupport,
  RustVersion,
} from "./types";

/** One noun for the client everywhere (dialog, sidebar, pause label). */
export const rustJobTitle = (es: boolean): string => (es ? "cliente Rust" : "Rust client");

export const isRust = (i: Pick<Instance, "runtime">): boolean => i.runtime === "rust";

/** Instances that can take mods, loaders, memory and sharing. */
export const isJava = (i: Pick<Instance, "runtime">): boolean => i.runtime !== "rust";

export const localized = (text: LocalizedText | null | undefined, es: boolean): string => (text ? (es ? text.es || text.en : text.en || text.es) : "");

const SUPPORT: Record<RustSupport, { en: string; es: string; hintEn: string; hintEs: string }> = {
  native: { en: "Native", es: "Nativa", hintEn: "The protocol the client was written for.", hintEs: "El protocolo para el que se escribió el cliente." },
  translated: { en: "Translated", es: "Traducida", hintEn: "Runs through a protocol translation: expect rough edges.", hintEs: "Funciona con una traducción de protocolo: puede tener detalles sin pulir." },
  untested: { en: "Untested", es: "Sin probar", hintEn: "Listed by the client; nobody has tried it yet.", hintEs: "La lista el cliente, pero todavía nadie la probó." },
};

export const supportLabel = (s: RustSupport, es: boolean): string => (es ? SUPPORT[s].es : SUPPORT[s].en);
export const supportHint = (s: RustSupport, es: boolean): string => (es ? SUPPORT[s].hintEs : SUPPORT[s].hintEn);

/** The version to preselect: the newest `native` one, else the first of the list (newest first). */
export function defaultRustVersion(versions: RustVersion[]): string {
  return (versions.find((v) => v.support === "native") ?? versions[0])?.mc ?? "";
}

/** `9f2c41a7d0b3...d3c8` -> `9f2c41a7…d3c8`: enough to compare by eye, short enough to fit. */
export function shortHash(hash: string | null | undefined): string | null {
  const h = (hash ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{16,}$/.test(h)) return null;
  return `${h.slice(0, 8)}\u2026${h.slice(-4)}`;
}

/** `https://github.com/Mates-Labs/litoral-rust-client/releases/download/...` -> `github.com/Mates-Labs/litoral-rust-client`. */
export function originOf(client: Pick<RustClientInfo, "buildUrl" | "sourceUrl" | "homepage">): string | null {
  for (const raw of [client.buildUrl, client.sourceUrl, client.homepage]) {
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if (u.protocol !== "https:") continue;
      const parts = u.pathname.split("/").filter(Boolean);
      return [u.host, ...parts.slice(0, 2)].join("/");
    } catch {
      /* not a URL: try the next one */
    }
  }
  return null;
}

/** What the "Rust" half of the dialog shows. */
export type RustPanel =
  | { kind: "loading" }
  /** Nothing to show and no saved copy to fall back on (the request failed). */
  | { kind: "error"; message: string }
  /** The catalog has no client, or the client lists no Minecraft versions. */
  | { kind: "empty" }
  /** The catalog lists the client but nothing is published yet ("coming soon"). */
  | { kind: "unavailable" }
  /** No build for this computer's system. */
  | { kind: "unsupported" }
  | {
      kind: "ready";
      client: RustClientInfo;
      versions: RustVersion[];
      installed: boolean;
      tag: string | null;
      /** The saved copy is older than it should be (could not refresh). */
      stale: boolean;
      source: RustCatalog["source"];
    };

export interface RustData {
  catalog: RustCatalog;
  client: RustClientInfo | null;
  versions: RustVersion[];
  status: RustInstallStatus;
}

export function rustPanel(data: RustData | null, error: string | null): RustPanel {
  if (!data) return error ? { kind: "error", message: error } : { kind: "loading" };
  if (!data.client) return { kind: "empty" };
  if (data.status.state === "unsupported") return { kind: "unsupported" };
  if (data.status.state === "unavailable" || !data.client.available) return { kind: "unavailable" };
  if (data.versions.length === 0) return { kind: "empty" };
  return {
    kind: "ready",
    client: data.client,
    versions: data.versions,
    installed: data.status.state === "installed",
    tag: data.status.state === "installed" ? data.status.tag : null,
    stale: data.catalog.stale,
    source: data.catalog.source,
  };
}

/** Why the Create button is off in Rust mode, in the player's language; null when it can be pressed. */
export function rustBlockReason(
  panel: RustPanel,
  litoralActive: boolean,
  version: string,
  es: boolean,
): string | null {
  if (!litoralActive) {
    return es
      ? "Necesitás tu cuenta Litoral activa para crear una instancia Rust."
      : "You need your Litoral account active to create a Rust instance.";
  }
  switch (panel.kind) {
    case "loading": return es ? "Esperá a que cargue la lista de versiones." : "Wait for the version list to load.";
    case "error": return es ? "No se pudo cargar la lista de versiones. Reintentá." : "The version list could not be loaded. Retry.";
    case "empty": return es ? "No hay versiones de Minecraft disponibles para el cliente Rust." : "There are no Minecraft versions available for the Rust client.";
    case "unavailable": return es ? "El cliente Rust todavía no está publicado." : "The Rust client is not published yet.";
    case "unsupported": return es ? "El cliente Rust todavía no está disponible para tu sistema." : "The Rust client is not available for your system yet.";
    case "ready":
      return panel.versions.some((v) => v.mc === version) ? null : es ? "Elegí una versión de Minecraft." : "Pick a Minecraft version.";
  }
}

/** What the player can do after a Rust client ended badly. */
export type ExitFix = "log" | "vcredist" | "vulkan" | "retry" | "reinstall" | "report" | "distro-help";

export interface RustExitAdvice {
  code: string;
  /** Actions worth offering, most useful first. */
  fixes: ExitFix[];
}

const EXITS: Record<string, ExitFix[]> = {
  rust_no_vulkan: ["retry", "vulkan", "report", "log"],
  rust_missing_library: ["reinstall", "vcredist", "distro-help", "report", "log"],
  rust_missing_binary: ["reinstall", "retry", "log"],
  rust_hash_mismatch: ["reinstall", "retry", "log"],
  rust_zip_unsafe: ["reinstall", "retry", "log"],
  rust_spawn_failed: ["reinstall", "report", "log"],
  rust_early_exit: ["retry", "report", "log"],
  rust_crashed: ["retry", "report", "log"],
  rust_assets_download_failed: ["retry", "log"],
  rust_glibc_too_old: ["distro-help", "report", "log"],
  rust_no_display: ["retry", "distro-help", "report", "log"],
};

/** `reason=noexec` in a `GameExit.detail`: the folder is mounted without permission to run programs. */
const isNoexec = (detail: string | null | undefined): boolean => /(?:^|\s)reason=noexec(?:\s|$)/.test(detail ?? "");

/**
 * The fix buttons that only make sense on one system. `windows`: the launcher runs on Windows.
 * On Linux, a missing system library and a `noexec` mount are fixed on the system, not by installing the client again:
 * the help of the distribution goes first and "Reinstall" is not offered.
 */
function forSystem(code: string, fixes: ExitFix[], windows: boolean, detail?: string | null): ExitFix[] {
  let out = fixes.filter((f) => (f === "vcredist" ? windows : f === "distro-help" ? !windows : true));
  if (!windows && (code === "rust_missing_library" || (code === "rust_spawn_failed" && isNoexec(detail)))) {
    out = ["distro-help", ...out.filter((f) => f !== "reinstall" && f !== "distro-help")];
  }
  return out;
}

/** True when the page runs on Windows (the WebView says so; false on Linux and anything else). */
export const onWindows = (): boolean => typeof navigator !== "undefined" && /win/i.test(navigator.platform || "");

/**
 * `GameExit.reason` -> advice; null for anything that is not a Rust client failure.
 * `windows` defaults to the system of the WebView: the Visual C++ button is only for Windows, the
 * "distribution help" one (opens `LINUX_HELP_URL`) only for the others. `detail` is `GameExit.detail`.
 */
export function rustExitAdvice(reason: string | undefined | null, windows: boolean = onWindows(), detail?: string | null): RustExitAdvice | null {
  if (!reason || !(reason in EXITS)) return null;
  return { code: reason, fixes: forSystem(reason, EXITS[reason]!, windows, detail) };
}

/** Where "How to fix it on Linux" goes: the section of that failure. */
export function distroHelpUrl(reason: string | undefined | null, detail?: string | null): string {
  if (reason === "rust_spawn_failed" && isNoexec(detail)) return `${LINUX_HELP_URL}#noexec`;
  if (reason === "rust_no_vulkan") return LINUX_VULKAN_URL;
  if (reason === "rust_glibc_too_old") return `${LINUX_HELP_URL}#glibc`;
  if (reason === "rust_missing_library" && /(?:^|\s)lib=\S+/.test(detail ?? "")) return `${LINUX_HELP_URL}#libraries`;
  if (reason === "rust_no_display") return `${LINUX_HELP_URL}#display`;
  return LINUX_HELP_URL;
}

export const FIX_LABEL: Record<ExitFix, [en: string, es: string]> = {
  log: ["View console", "Ver consola"],
  reinstall: ["Reinstall client", "Reinstalar cliente"],
  vulkan: ["Update the graphics driver", "Actualizar el driver de video"],
  vcredist: ["Get the Visual C++ runtime", "Obtener el runtime de Visual C++"],
  retry: ["Try again", "Reintentar"],
  report: ["Send log", "Enviar registro"],
  "distro-help": ["How to fix it on Linux", "Cómo arreglarlo en Linux"],
};

/** True when the error text of a launch is the "needs a Litoral account" refusal. */
export const needsLitoralAccount = (code: string | null | undefined): boolean => code === "rust_needs_litoral_account";

/** Official page of the Visual C++ runtime, for `rust_missing_library`. */
export const VULKAN_URL = "https://www.vulkan.org/tools#vulkan-gpu-resources";
/** Vulkan and library help for each distribution. */
export const LINUX_HELP_URL = "https://github.com/PedroRouge/litoral-launcher/blob/main/docs/LINUX.md";
export const LINUX_VULKAN_URL = `${LINUX_HELP_URL}#vulkan`;
/** The page that helps with a missing Vulkan: the one of the system the launcher runs on. */
export const vulkanHelpUrl = (windows: boolean = onWindows()): string => (windows ? VULKAN_URL : LINUX_VULKAN_URL);
export const VCREDIST_URL = "https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist";

/** Asks the sidebar to open the account menu (sign in, or pick the Litoral account). */
export const OPEN_ACCOUNT_EVENT = "litoral:open-account";
export const openAccountMenu = (): void => {
  window.dispatchEvent(new Event(OPEN_ACCOUNT_EVENT));
};
