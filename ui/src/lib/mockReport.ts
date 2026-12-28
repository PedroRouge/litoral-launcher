/**
 * Stand-in for the "Send log" commands, so the dialog can be reviewed without the Rust side.
 *
 * `sessionStorage.mockReport` picks what sending does: `ok` (default), `offline`, `rate`, `big`,
 * `secret`, `off`, `consent`, `expired` (once), `server`. Same codes and shapes as the real backend (see `types.ts`).
 */
import { scrub } from "./mockScrub.ts";
import type { ReportPreview, ReportPreviewArgs, ReportReceipt, ReportSection, ReportSectionName, ReportSendArgs } from "./types";

const MAX_BYTES = 64 * 1024;
const MAX_COMMENT = 500;
const TTL_MS = 10 * 60 * 1000;

export interface MockReportHost {
  delay: (ms: number) => Promise<void>;
  /** Names that must never reach the report (account, instances). */
  names?: () => string[];
  /** "rust" or "java" for an instance id. */
  runtimeOf?: (id: string) => string | undefined;
}

const flag = (): string => (typeof window === "undefined" ? "" : window.sessionStorage.getItem("mockReport") ?? "").trim();

const section = (name: ReportSectionName, es: string, en: string, text: string): ReportSection => ({
  name,
  label: { es, en },
  lines: text ? text.split("\n").length : 0,
  bytes: new TextEncoder().encode(text).length,
  text,
  included: true,
});

export function createMockReport(host: MockReportHost) {
  const drafts = new Map<string, { preview: ReportPreview; expiresAt: number }>();
  let receipts: ReportReceipt[] = [];
  let counter = 0;

  const draft = (id: string): ReportPreview => {
    const found = drafts.get(id);
    if (!found || found.expiresAt <= Date.now()) throw new Error("report_draft_expired: the preview is too old; build it again");
    return found.preview;
  };

  const pick = (p: ReportPreview, include: ReportSectionName[]): ReportSection[] => {
    for (const n of include) if (!p.sections.some((s) => s.name === n)) throw new Error(`report_draft_expired: the draft has no section ${n}`);
    return p.sections.filter((s) => s.name === "system" || include.includes(s.name));
  };

  const textOf = (sections: ReportSection[], comment: string): string =>
    sections.map((s) => `=== ${s.name} ===\n${s.text}\n\n`).join("") + (comment ? `=== comment ===\n${comment}\n` : "");

  const checkComment = (comment?: string): string => {
    const c = (comment ?? "").trim();
    if ([...c].length > MAX_COMMENT) throw new Error(`report_too_large: the comment is longer than ${MAX_COMMENT} characters`);
    return c;
  };

  return {
    preview: async (args: ReportPreviewArgs): Promise<ReportPreview> => {
      await host.delay(350);
      const rust = args.scope.kind === "instance" && (host.runtimeOf?.(args.scope.id) ?? "rust") === "rust";
      const hasInstance = args.scope.kind === "instance";
      const sections: ReportSection[] = [
        section("system", "Datos del equipo", "System", [
          "Launcher: 0.1.39",
          "OS: linux Ubuntu 22.04",
          "Architecture: x86_64",
          "Distribution: ubuntu 22.04",
          "Session: wayland",
          "Package: appimage",
          "RAM: 16384 MB, 8 threads",
          "GPU: llvmpipe (driver llvmpipe, Vulkan 1.3.255)",
          `Language: ${args.lang ?? "es"}`,
          `Kind: ${rust ? "rust" : "launcher"}`,
          ...(args.reason ? [`Reason: ${args.reason}`] : []),
          ...(args.exitCode !== undefined ? [`Exit code: ${args.exitCode}`] : []),
        ].join("\n")),
      ];
      if (hasInstance && !rust) {
        sections.push(section("launcher_log", "Registro del launcher", "Launcher log", (args.lines ?? []).filter((l) => l.startsWith("[launcher]")).join("\n") || "[launcher] Launching <name> (1.21)"));
      }
      if (rust) {
        sections.push(
          section("launcher_log", "Registro del launcher", "Launcher log", "[launcher] Launching <name> (26.3) with Litoral Rust Client v0.2.16-litoral.1\n[launcher] rust_no_vulkan: no Vulkan"),
          section("game_log", "Registro del juego", "Game log", (args.lines && args.lines.length ? args.lines : ["wgpu: no suitable Vulkan adapter found", "Error: this device does not support Vulkan"]).join("\n")),
        );
      }
      // The same cleaning as the real backend, and the counter counts what really changed.
      let redactions = 0;
      for (let i = 0; i < sections.length; i++) {
        const s = sections[i]!;
        const clean = scrub(s.text, host.names?.() ?? []);
        redactions += clean.count;
        sections[i] = section(s.name, s.label.es, s.label.en, clean.text);
      }
      const totalBytes = sections.reduce((n, s) => n + s.bytes, 0);
      const id = `mock-draft-${++counter}`;
      const out: ReportPreview = {
        draftId: id,
        expiresAt: Date.now() + TTL_MS,
        system: {
          launcherVersion: "0.1.39",
          os: "linux",
          osVersion: "Ubuntu 22.04",
          arch: "x86_64",
          distro: "ubuntu 22.04",
          session: "wayland",
          pkg: "appimage",
          gpu: "llvmpipe (driver llvmpipe, Vulkan 1.3.255)",
          lang: args.lang ?? "es",
          kind: rust ? "rust" : "launcher",
          reason: args.reason,
          exitCode: args.exitCode,
        },
        sections,
        totalBytes: flag() === "big" ? MAX_BYTES - 200 : totalBytes,
        maxBytes: MAX_BYTES,
        redactions,
      };
      drafts.set(id, { preview: out, expiresAt: out.expiresAt });
      return out;
    },

    text: async (draftId: string, include: ReportSectionName[], comment?: string): Promise<string> => textOf(pick(draft(draftId), include), checkComment(comment)),

    saveFile: async (draftId: string, include: ReportSectionName[], comment: string | undefined): Promise<boolean> => {
      textOf(pick(draft(draftId), include), checkComment(comment));
      await host.delay(100);
      return true;
    },

    send: async (args: ReportSendArgs): Promise<ReportReceipt> => {
      await host.delay(700);
      if (!args.consent) throw new Error("report_consent_required: the player has not agreed to send the report");
      const p = draft(args.draftId);
      pick(p, args.include);
      checkComment(args.comment);
      switch (flag()) {
        case "offline": throw new Error("report_offline: the report server could not be reached");
        case "rate": throw new Error("report_rate_limited: retry_after=1800");
        case "big": throw new Error("report_too_large: the report is over the limit");
        case "secret": throw new Error("report_unsafe: something that looks like a secret is still in the report");
        case "off": throw new Error("report_disabled: reports are turned off right now");
        case "consent": throw new Error("report_consent_required: the player has not agreed to send the report");
        case "server": throw new Error("report_server_error: the report server answered with an error");
        case "expired": {
          window.sessionStorage.removeItem("mockReport");
          drafts.delete(args.draftId);
          throw new Error("report_draft_expired: the preview is too old; build it again");
        }
      }
      drafts.delete(args.draftId);
      const code = `LR-${(0x4e5a30 + counter * 977).toString(32).toUpperCase().padStart(8, "0").slice(-8)}`;
      const receipt: ReportReceipt = { code, retentionDays: 30, sentAt: Date.now(), canErase: true };
      receipts = [receipt, ...receipts].slice(0, 50);
      return receipt;
    },

    list: async (): Promise<ReportReceipt[]> => receipts.slice(),

    erase: async (code: string): Promise<void> => {
      await host.delay(300);
      if (!receipts.some((r) => r.code === code)) throw new Error("report_server_error: no such report here");
      if (flag() === "offline") throw new Error("report_offline: the report server could not be reached");
      receipts = receipts.filter((r) => r.code !== code);
    },

    reset: (): void => {
      drafts.clear();
      receipts = [];
    },
  };
}
