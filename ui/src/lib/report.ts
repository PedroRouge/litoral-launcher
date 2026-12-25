/**
 * Pure rules of the "Send log" dialog (no React, no IPC), so `test/report.test.mjs` can check them.
 */
import { formatBytes } from "./format.ts";
import type { ReportErrorCode, ReportPreview, ReportSection, ReportSectionName } from "./types";

export const MAX_COMMENT = 500;
/** Warn when the report is this close to the limit. */
export const NEAR_LIMIT = 0.9;
export const CONTACT_EMAIL = "hola@litoralabs.vexy.host";
export const PRIVACY_URL = "https://litoral-launcher-api.pedrorouge2022.workers.dev/privacy";

const REPORT_CODES: readonly ReportErrorCode[] = [
  "report_consent_required", "report_draft_expired", "report_too_large", "report_unsafe",
  "report_offline", "report_rate_limited", "report_disabled", "report_server_error",
];
export const isReportCode = (code: string | null | undefined): code is ReportErrorCode => !!code && (REPORT_CODES as readonly string[]).includes(code);

/** Seconds the server asks to wait (`retry_after=1800`), 0 when it does not say. */
export function retryAfter(detail: string | null | undefined): number {
  const n = Number(/(?:^|\s)retry_after=(\d+)/.exec(detail ?? "")?.[1]);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 86_400) : 0;
}

/** `1800` -> `30:00`; `65` -> `1:05`. */
export function clock(secs: number): string {
  const s = Math.max(0, Math.ceil(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(r)}` : `${m}:${two(r)}`;
}

/** Sections that start ticked: the ones the backend marks as included, plus nothing else. `system` is not a choice. */
export function defaultInclude(preview: ReportPreview): ReportSectionName[] {
  return preview.sections.filter((s) => s.name !== "system" && s.included).map((s) => s.name);
}

/** Sections the player can tick or untick. */
export const optionalSections = (preview: ReportPreview): ReportSection[] => preview.sections.filter((s) => s.name !== "system");

const utf8 = (text: string): number => new TextEncoder().encode(text).length;

/** Size of what would go: `system` + ticked sections + the comment. */
export function sendBytes(preview: ReportPreview, include: ReportSectionName[], comment: string): number {
  const body = preview.sections.filter((s) => s.name === "system" || include.includes(s.name)).reduce((n, s) => n + s.bytes, 0);
  return body + utf8(comment.trim());
}

/** The player has typed something that closing would lose. */
export const hasComment = (comment: string): boolean => comment.trim().length > 0;

/** Why Send is off (in the player's language), or null when it can be pressed. */
export function sendBlock(opts: {
  es: boolean;
  loaded: boolean;
  consent: boolean;
  /** Seconds left until the server lets the player send again. */
  wait: number;
  disabled: boolean;
  unsafe: boolean;
  tooLong: boolean;
}): string | null {
  const { es } = opts;
  if (!opts.loaded) return es ? "Esperá a que termine de armarse la vista previa." : "Wait for the preview to finish building.";
  if (opts.disabled) return es ? "Los reportes están desactivados por ahora. Podés copiar o guardar el registro." : "Reports are turned off right now. You can copy or save the log.";
  if (opts.unsafe) return es ? "Nada se envía mientras haya algo sensible. Destildá la sección o copiá el registro." : "Nothing is sent while something sensitive is in it. Untick the section or copy the log.";
  if (opts.tooLong) return es ? `El comentario pasa los ${MAX_COMMENT} caracteres.` : `The comment is over ${MAX_COMMENT} characters.`;
  if (opts.wait > 0) return es ? `Podés volver a enviar en ${clock(opts.wait)}.` : `You can send again in ${clock(opts.wait)}.`;
  if (!opts.consent) return es ? "Para enviar, marcá la casilla de consentimiento." : "To send, tick the consent box.";
  return null;
}

/** Under 1 KB the real number ("150 B"), so a tiny section never reads as "1 KB". */
export const fmtBytes = (bytes: number, language: "en" | "es"): string => (bytes < 1024 ? `${bytes} B` : formatBytes(bytes, language));

/** What a failed erase says: its own words, not the send backup advice. */
export const eraseFailText = (es: boolean): string => (es ? "No se pudo borrar el reporte. Probá de nuevo." : "The report could not be erased. Try again.");

/** `LR-AB12CD34` shaped code (what the server hands out). */
export const isReportCodeText = (code: string): boolean => /^LR-[0-9A-Z]{8}$/.test(code);

/** When the server erases a report by itself. */
export const expiresAt = (r: { sentAt: number; retentionDays: number }): number => r.sentAt + r.retentionDays * 86_400_000;
