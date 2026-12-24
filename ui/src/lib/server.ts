/**
 * What the account server says about itself (status, notice, news) and about me (sanctions, an old launcher).
 * No React and no IPC here, so the rules are tested with `npm test`.
 */

export type Feature = "voice" | "sharing" | "uploads" | "communities";

export interface Notice { id: number; text: string; level: "info" | "warning"; expiresAt: number | null }

export interface ServerStatus {
  features: Partial<Record<Feature, boolean>>;
  minVersion: string | null;
  notice: Notice | null;
  newsRev: number;
}

export interface NewsItem { id: number; title: string; body: string; link: string | null; createdAt: number; updatedAt: number }

export interface Sanction {
  kind: "suspended" | "banned";
  /** Unix seconds; null when it has no end. */
  until: number | null;
  reason: string | null;
}

export interface ServerState {
  status: ServerStatus | null;
  sanction: Sanction | null;
  /** The server refused this launcher for being old, naming this version. */
  refusedBelow: string | null;
  /** When an administrator last reset my password. The notice cannot be dismissed. */
  passwordResetAt: number | null;
}

/** `This account is suspended until 2026-12-24 18:00 UTC. Reason: x` or `This account is banned. Reason: x`. */
export function parseSanction(message: string): Sanction {
  const until = /suspended until (\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC/.exec(message);
  const reason = /Reason: ([\s\S]*)$/.exec(message)?.[1]?.trim() ?? null;
  return {
    kind: /account is banned/.test(message) ? "banned" : "suspended",
    until: until ? Math.floor(Date.parse(`${until[1]}T${until[2]}:00Z`) / 1000) : null,
    reason: reason && reason !== "not given" ? reason : null,
  };
}

/** `current` is older than `minimum` (both `x.y.z`); unknown versions are never old. */
export function versionBelow(current: string, minimum: string | null | undefined): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number);
  const have = parse(current);
  const want = minimum ? parse(minimum) : undefined;
  if (!have || !want) return false;
  for (let i = 0; i < 3; i++) if (have[i] !== want[i]) return have[i]! < want[i]!;
  return false;
}

/** This launcher's version, once known. */
let running = "";
let state: ServerState = { status: null, sanction: null, refusedBelow: null, passwordResetAt: null };
const listeners = new Set<() => void>();

const set = (next: Partial<ServerState>) => {
  const merged = { ...state, ...next };
  if (JSON.stringify(merged) === JSON.stringify(state)) return;
  state = merged;
  listeners.forEach((l) => l());
};

export const serverStore = {
  get: () => state,
  subscribe: (l: () => void) => {
    listeners.add(l);
    return () => void listeners.delete(l);
  },
  running: (version: string) => {
    running = version;
  },
  /** A status this launcher satisfies lifts an earlier refusal: the minimum was corrected. */
  status: (status: ServerStatus) => set(running && !versionBelow(running, status.minVersion) ? { status, refusedBelow: null } : { status }),
  passwordReset: (at: number | null) => set({ passwordResetAt: at }),
  /** Fed by every failed command: only the codes about the account or the launcher matter. */
  failed: (code: string | null, message: string) => {
    if (code === "account_banned" || code === "account_suspended") set({ sanction: parseSanction(message) });
    else if (code === "launcher_outdated") set({ refusedBelow: /version (\d+\.\d+\.\d+)/.exec(message)?.[1] ?? state.status?.minVersion ?? "" });
  },
  /** Asks again: a lifted sanction, or another account. */
  clear: () => set({ sanction: null, refusedBelow: null, passwordResetAt: null }),
};

export const featureOn = (status: ServerStatus | null, feature: Feature): boolean => status?.features[feature] !== false;

/* ---------- news kept on disk, so the home screen paints at once and works offline ---------- */

const NEWS_KEY = "litoral.news";
const NOTICE_KEY = "litoral.notice.dismissed";

export interface StoredNews { rev: number; news: NewsItem[] }

export function readNews(store: Pick<Storage, "getItem">): StoredNews | null {
  try {
    const v = JSON.parse(store.getItem(NEWS_KEY) ?? "null") as Partial<StoredNews> | null;
    return v && typeof v.rev === "number" && Array.isArray(v.news) ? { rev: v.rev, news: v.news } : null;
  } catch {
    return null;
  }
}

export function writeNews(store: Pick<Storage, "setItem">, news: StoredNews): void {
  try {
    store.setItem(NEWS_KEY, JSON.stringify(news));
  } catch {
    // Full or blocked storage: the list stays in memory.
  }
}

export const dismissedNotice = (store: Pick<Storage, "getItem">): number => Number(store.getItem(NOTICE_KEY) ?? 0);
export const dismissNotice = (store: Pick<Storage, "setItem">, id: number): void => store.setItem(NOTICE_KEY, String(id));

export const sanctionUntil = (until: number, es: boolean): string =>
  new Date(until * 1000).toLocaleString(es ? "es" : "en", { dateStyle: "long", timeStyle: "short" });

/** The server answers these in English; the launcher says them in the player's language. Null = keep the server's text. */
export function refusalText(code: string | null, detail: string, es: boolean): string | null {
  if (code === "account_banned" || code === "account_suspended") {
    const s = parseSanction(detail);
    const head = s.until === null
      ? (es ? "Tu cuenta está bloqueada de forma permanente." : "Your account is banned.")
      : (es ? `Tu cuenta está suspendida hasta el ${sanctionUntil(s.until, es)}.` : `Your account is suspended until ${sanctionUntil(s.until, es)}.`);
    return s.reason ? `${head} ${es ? "Motivo" : "Reason"}: ${s.reason}` : head;
  }
  if (code === "feature_disabled") return es ? "Los administradores apagaron esta función por ahora." : detail;
  if (code === "launcher_outdated") return es ? "Actualizá Litoral Launcher para usar las funciones en línea." : detail;
  if (code === "password_change_required") return es ? "Primero cambiá tu contraseña temporal en la web." : detail;
  if (code === "temp_password_expired") return es ? "La contraseña temporal venció. Pedí a un administrador una nueva." : detail;
  return null;
}
