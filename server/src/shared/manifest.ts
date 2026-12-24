/** The list of files of a shared server: paths and chunk hashes. Everything is validated here. */
import { ApiError } from "../util";

/** One chunk as stored: 1 MiB of a file, compressed. */
export const CHUNK_MAX_BYTES = 1024 * 1024 + 64 * 1024;
/** Compressed size of one whole server. */
export const WORLD_MAX_BYTES = 300 * 1024 * 1024;
/** D1 refuses values near 2 MB. */
export const MANIFEST_MAX_CHARS = 900_000;
const MAX_FILES = 5000;
const MAX_MODS = 800;

const DIRS = /^(world|world_nether|world_the_end|config|defaultconfigs|serverconfig|kubejs|scripts|mods)$/;
const ROOT_FILES = new Set(["server.properties", "whitelist.json", "ops.json", "banned-players.json", "server-icon.png"]);
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
const HASH = /^[0-9a-f]{64}$/;

export interface Manifest {
  files: { p: string; s: number; c: [string, number][] }[];
  mods: { p: string; sha1: string; source: "modrinth" | "curseforge"; project: string; file: string; name: string }[];
}

const bad = (what: string) => new ApiError(400, "bad_manifest", `The file list is not valid: ${what}.`);

export function safePath(p: unknown): p is string {
  if (typeof p !== "string" || !p || p.length > 240) return false;
  const parts = p.split("/");
  const clean = parts.every((s) => s !== "" && s !== "." && s !== ".." && !/[\\:*?"<>|\u0000-\u001f]/.test(s) && !/[. ]$/.test(s) && !RESERVED.test(s));
  if (!clean) return false;
  return parts.length === 1 ? ROOT_FILES.has(p) : DIRS.test(parts[0]!);
}

export const isHash = (h: unknown): h is string => typeof h === "string" && HASH.test(h);

export function parseManifest(v: unknown): Manifest {
  const o = (v ?? {}) as { files?: unknown; mods?: unknown };
  if (!Array.isArray(o.files) || !Array.isArray(o.mods)) throw bad("missing lists");
  if (o.files.length > MAX_FILES || o.mods.length > MAX_MODS) throw bad("too many files");
  const seen = new Set<string>();
  const unique = (p: string) => {
    const k = p.toLowerCase();
    if (seen.has(k)) throw bad("a path is repeated");
    seen.add(k);
    return p;
  };
  const files = o.files.map((f) => {
    const e = (f ?? {}) as { p?: unknown; s?: unknown; c?: unknown };
    if (!safePath(e.p)) throw bad("a path is not allowed");
    if (typeof e.s !== "number" || !Number.isSafeInteger(e.s) || e.s < 0 || !Array.isArray(e.c)) throw bad("a file entry");
    const c = e.c.map((x): [string, number] => {
      if (!Array.isArray(x) || !isHash(x[0]) || !Number.isSafeInteger(x[1]) || x[1] <= 0 || x[1] > CHUNK_MAX_BYTES) throw bad("a chunk");
      return [x[0], x[1] as number];
    });
    return { p: unique(e.p), s: e.s, c };
  });
  const mods = o.mods.map((m) => {
    const e = (m ?? {}) as Record<string, unknown>;
    const { p, sha1, source, project, file, name } = e;
    if (!safePath(p) || !p.startsWith("mods/") || !p.endsWith(".jar")) throw bad("a mod path");
    if (typeof sha1 !== "string" || !/^[0-9a-f]{40}$/.test(sha1)) throw bad("a mod hash");
    if (source !== "modrinth" && source !== "curseforge") throw bad("a mod source");
    if (typeof project !== "string" || !/^[A-Za-z0-9]{1,24}$/.test(project) || typeof file !== "string" || !/^[A-Za-z0-9]{1,24}$/.test(file)) throw bad("a mod id");
    return { p: unique(p), sha1, source, project, file, name: typeof name === "string" ? name.slice(0, 80) : "mod" } as Manifest["mods"][number];
  });
  return { files, mods };
}

/** Every distinct chunk with its stored size. */
export function chunksOf(m: Manifest): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of m.files) for (const [h, s] of f.c) out.set(h, s);
  return out;
}

export const sum = (values: Iterable<number>): number => {
  let n = 0;
  for (const v of values) n += v;
  return n;
};
