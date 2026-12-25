/**
 * What admins change without a deploy. Every value is validated on write, clamped to the hard caps below on
 * read, and cached per isolate, so checking a switch or a limit costs no query on most requests.
 */
import { MAX_FILE_BYTES } from "./chat/filetypes";
import { LIMITS } from "./communities/access";
import { WORLD_MAX_BYTES } from "./shared/manifest";
import { ApiError, type Env, now } from "./util";

export const CACHE_SECONDS = 30;

export const FEATURES = ["voice", "sharing", "uploads", "communities", "reports"] as const;
export type Feature = (typeof FEATURES)[number];

const MB = 1024 * 1024;
export const LIMIT_RULES = {
  maxFileBytes: { min: MB, max: MAX_FILE_BYTES, def: MAX_FILE_BYTES },
  maxWorldBytes: { min: 10 * MB, max: WORLD_MAX_BYTES, def: WORLD_MAX_BYTES },
  communitiesOwned: { min: 0, max: 10, def: LIMITS.owned },
  communitiesJoined: { min: 1, max: 30, def: LIMITS.joined },
} as const;
export type Limits = Record<keyof typeof LIMIT_RULES, number>;

export interface Notice {
  /** Changes on every publication, so a launcher can remember what was dismissed. */
  id: number;
  text: string;
  level: "info" | "warning";
  expiresAt: number | null;
}

export interface Settings {
  registrationOpen: boolean;
  features: Record<Feature, boolean>;
  limits: Limits;
  minVersion: string | null;
  notice: Notice | null;
  newsRev: number;
}

export const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

let cache: { at: number; stored: Map<string, unknown> } | undefined;
export const resetSettingsCache = () => {
  cache = undefined;
};

function build(env: Env, stored: Map<string, unknown>): Settings {
  const features = (stored.get("features") ?? {}) as Partial<Record<Feature, boolean>>;
  const limits = (stored.get("limits") ?? {}) as Partial<Limits>;
  return {
    registrationOpen: (stored.get("registrationOpen") as boolean | undefined) ?? env.OPEN_REGISTRATION === "true",
    features: Object.fromEntries(FEATURES.map((f) => [f, features[f] !== false])) as Record<Feature, boolean>,
    limits: Object.fromEntries(
      Object.entries(LIMIT_RULES).map(([k, r]) => [k, Math.min(r.max, Math.max(r.min, limits[k as keyof Limits] ?? r.def))]),
    ) as Limits,
    minVersion: (stored.get("minVersion") as string | null | undefined) ?? null,
    notice: (stored.get("notice") as Notice | null | undefined) ?? null,
    newsRev: (stored.get("newsRev") as number | undefined) ?? 0,
  };
}

export async function settings(env: Env): Promise<Settings> {
  if (cache && now() - cache.at < CACHE_SECONDS) return build(env, cache.stored);
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
  cache = { at: now(), stored: new Map(results.map((r) => [r.key, JSON.parse(r.value) as unknown])) };
  return build(env, cache.stored);
}

export async function save(env: Env, values: Record<string, unknown>): Promise<void> {
  const t = now();
  await env.DB.batch(
    Object.entries(values).map(([key, value]) =>
      env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(key, JSON.stringify(value), t),
    ),
  );
  resetSettingsCache();
}

/** What every launcher and the website may know. Nothing here is about a person. */
export async function publicStatus(env: Env) {
  const s = await settings(env);
  const notice = s.notice && (s.notice.expiresAt === null || s.notice.expiresAt > now()) ? s.notice : null;
  return { ...s, notice };
}

export const disabled = () => new ApiError(503, "feature_disabled", "The administrators have turned this feature off for now.");

/** Launchers up to now identify themselves as `LitoralLauncher/x.y.z`. Anything else (the website) passes. */
export async function requireVersion(req: Request, env: Env): Promise<void> {
  const ua = /^LitoralLauncher\/(\d+)\.(\d+)\.(\d+)/.exec(req.headers.get("user-agent") ?? "");
  if (!ua) return;
  const min = (await settings(env)).minVersion;
  if (!min) return;
  const want = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const have = Number(ua[i + 1]);
    if (have > want[i]!) return;
    if (have < want[i]!) throw new ApiError(426, "launcher_outdated", `Update Litoral Launcher to version ${min} or newer to use online features.`, { minVersion: min });
  }
}
