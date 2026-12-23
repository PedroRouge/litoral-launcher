import { ApiError } from "../util";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export interface FileType {
  mime: string;
  /** Allowed extensions; the first one is appended when the name has none of them. */
  exts: readonly string[];
  matches: (b: Uint8Array) => boolean;
}

const at = (b: Uint8Array, offset: number, sig: string) => [...sig].every((c, i) => b[offset + i] === c.charCodeAt(0));

const isText = (b: Uint8Array) => {
  if (b.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(b);
    return true;
  } catch {
    return false;
  }
};

/** Everything that can be uploaded. Nothing executable and nothing a browser would run (no HTML, no SVG). */
export const FILE_TYPES: readonly FileType[] = [
  { mime: "image/png", exts: ["png"], matches: (b) => at(b, 0, "\x89PNG\r\n\x1a\n") },
  { mime: "image/jpeg", exts: ["jpg", "jpeg"], matches: (b) => at(b, 0, "\xff\xd8\xff") },
  { mime: "image/gif", exts: ["gif"], matches: (b) => at(b, 0, "GIF87a") || at(b, 0, "GIF89a") },
  { mime: "image/webp", exts: ["webp"], matches: (b) => at(b, 0, "RIFF") && at(b, 8, "WEBP") },
  { mime: "audio/webm", exts: ["webm"], matches: (b) => at(b, 0, "\x1a\x45\xdf\xa3") },
  { mime: "audio/ogg", exts: ["ogg", "opus"], matches: (b) => at(b, 0, "OggS") },
  { mime: "audio/mpeg", exts: ["mp3"], matches: (b) => at(b, 0, "ID3") || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0) },
  { mime: "audio/mp4", exts: ["m4a", "mp4"], matches: (b) => at(b, 4, "ftyp") },
  { mime: "audio/wav", exts: ["wav"], matches: (b) => at(b, 0, "RIFF") && at(b, 8, "WAVE") },
  { mime: "application/pdf", exts: ["pdf"], matches: (b) => at(b, 0, "%PDF-") },
  { mime: "application/zip", exts: ["zip"], matches: (b) => at(b, 0, "PK\x03\x04") },
  { mime: "text/plain", exts: ["txt", "log"], matches: isText },
  { mime: "application/json", exts: ["json"], matches: isText },
];

/** The declared type has to be on the list and the first bytes have to agree with it. */
export function detectType(declared: string | null, bytes: Uint8Array): FileType {
  const mime = (declared ?? "").split(";")[0]!.trim().toLowerCase();
  const type = FILE_TYPES.find((t) => t.mime === mime);
  if (!type || !type.matches(bytes)) throw new ApiError(415, "bad_type", "That kind of file cannot be sent.");
  return type;
}

/** A name that is safe to show and to save on Windows, always ending in an extension of its real type. */
export function safeName(raw: string, type: FileType): string {
  let name = raw
    .split(/[\\/]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069<>:"|?*]/g, "")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const keep = type.exts.includes(ext);
  let stem = keep ? name.slice(0, dot) : name;
  stem = stem.slice(0, 70).trim() || "file";
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem)) stem = `_${stem}`;
  name = `${stem}.${keep ? ext : type.exts[0]}`;
  return name;
}
