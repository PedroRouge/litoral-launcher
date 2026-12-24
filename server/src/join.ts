import { ApiError, parseAddress } from "./util";

const LOADERS = ["vanilla", "fabric", "forge", "neoforge", "quilt"];
const SOURCES = ["curseforge", "modrinth", "local"];
const KINDS = ["mods", "resourcepacks", "shaders"];
const MAX_MODS = 600;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const VERSION_RE = /^[0-9A-Za-z._+-]{1,40}$/;
const SHA1_RE = /^[0-9a-f]{40}$/;
const MOD_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
/** A bare file name of a jar or pack: no folders, no drive letters, nothing hidden. */
const FILE_RE = /^(?!\.)[^/\\:\u0000-\u001f\u007f]{1,160}$/;

const bad = (what: string): never => {
  throw new ApiError(400, "bad_join", `The join offer is not valid: ${what}.`);
};

const object = (v: unknown, what: string): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(what);

const match = (v: unknown, re: RegExp, what: string): string => (typeof v === "string" && re.test(v) ? v : bad(what));

const optional = (v: unknown, re: RegExp, what: string): string | null => (v == null ? null : match(v, re, what));

const oneOf = (v: unknown, list: string[], what: string): string => (typeof v === "string" && list.includes(v) ? v : bad(what));

const label = (v: unknown, max: number, what: string): string => {
  const t = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
  return t && t.length <= max ? t : bad(what);
};

function parseMod(v: unknown) {
  const m = object(v, "a mod");
  const source = oneOf(m.source, SOURCES, "mod source");
  const local = source === "local";
  return {
    source,
    kind: oneOf(m.kind, KINDS, "mod kind"),
    id: local ? "" : match(m.id, ID_RE, "mod id"),
    file: local ? "" : match(m.file, ID_RE, "mod file"),
    name: label(m.name, 80, "mod name"),
    fileName: match(m.fileName, FILE_RE, "file name"),
    sha1: optional(m.sha1, SHA1_RE, "sha1"),
    modId: optional(m.modId, MOD_ID_RE, "jar mod id"),
  };
}

/** Rebuilds the offer field by field, so only what is listed here is ever stored or shown to a friend. */
export function parseJoin(v: unknown): { address: string; manifest: string } {
  const j = object(v, "join");
  const m = object(j.manifest, "manifest");
  const mods = Array.isArray(m.mods) ? m.mods : bad("mods");
  if (mods.length > MAX_MODS) bad(`more than ${MAX_MODS} mods`);
  const pack = m.modpack == null ? null : object(m.modpack, "modpack");
  return {
    address: parseAddress(j.address),
    manifest: JSON.stringify({
      name: label(m.name, 64, "name"),
      mcVersion: match(m.mcVersion, VERSION_RE, "Minecraft version"),
      loader: oneOf(m.loader, LOADERS, "loader"),
      loaderVersion: optional(m.loaderVersion, VERSION_RE, "loader version"),
      modpack: pack && {
        source: oneOf(pack.source, ["curseforge", "modrinth"], "modpack source"),
        id: match(pack.id, ID_RE, "modpack id"),
        file: match(pack.file, ID_RE, "modpack file"),
        name: label(pack.name, 64, "modpack name"),
      },
      mods: mods.map(parseMod),
    }),
  };
}
