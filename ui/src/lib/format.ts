import type { Loader } from "./types";

export const LOADER_LABEL: Record<Loader, string> = {
  vanilla: "Vanilla",
  fabric: "Fabric",
  quilt: "Quilt",
  forge: "Forge",
  neoforge: "NeoForge",
};

/** "No mods" ("Sin mods") / "1 mod" / "458 mods"; null for Vanilla, which has no mod list. */
export function formatMods(loader: Loader, count: number, language: "en" | "es" = "en"): string | null {
  if (loader === "vanilla") return null;
  if (count <= 0) return language === "es" ? "Sin mods" : "No mods";
  return `${count} ${count === 1 ? "mod" : "mods"}`;
}

export function formatPlaytime(min: number): string {
  if (min < 1) return "0m";
  if (min < 60) return `${Math.round(min)}m`;
  return `${Math.floor(min / 60)}h`;
}

type Lang = "en" | "es";

const locale = (language: Lang) => (language === "es" ? "es-AR" : "en-US");

/** At most one decimal, with the separator of the language: 12 / 11.5 / 11,5. */
export function formatDecimal(n: number, language: Lang = "en"): string {
  return n.toLocaleString(locale(language), { maximumFractionDigits: 1 });
}

export function formatLastPlayed(ts: number | null, language: Lang = "en", now = Date.now()): string {
  const es = language === "es";
  if (ts === null) return es ? "Nunca" : "Never";
  const days = Math.floor((startOfDay(now) - startOfDay(ts)) / 86_400_000);
  if (days <= 0) return es ? "Hoy" : "Today";
  if (days === 1) return es ? "Ayer" : "Yesterday";
  if (days < 7) return es ? `Hace ${days} días` : `${days} days ago`;
  if (days < 30) return es ? `Hace ${Math.floor(days / 7)} sem` : `${Math.floor(days / 7)} wk ago`;
  const months = Math.floor(days / 30);
  return es ? `Hace ${months} ${months === 1 ? "mes" : "meses"}` : `${months} mo ago`;
}

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function formatGb(mb: number, language: Lang = "en"): string {
  return `${formatDecimal(mb / 1024, language)} GB`;
}

export function formatClock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 1,234 -> "1.2K"; 412,300,000 -> "412.3M". */
export function formatCount(n: number, language: Lang = "en"): string {
  if (n >= 1_000_000_000) return `${formatDecimal(n / 1_000_000_000, language)}B`;
  if (n >= 1_000_000) return `${formatDecimal(n / 1_000_000, language)}M`;
  if (n >= 1_000) return `${formatDecimal(n / 1_000, language)}K`;
  return String(n);
}

/** "1234 downloads" / "1,2K descargas". */
export function formatDownloads(n: number, language: Lang = "en"): string {
  return `${formatCount(n, language)} ${language === "es" ? (n === 1 ? "descarga" : "descargas") : n === 1 ? "download" : "downloads"}`;
}

export function formatBytes(bytes: number, language: Lang = "en"): string {
  if (bytes >= 1_048_576) return `${formatDecimal(bytes / 1_048_576, language)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function formatDate(iso: string, language: Lang = "en"): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(locale(language), { year: "numeric", month: "short", day: "numeric" });
}
