import { ApiError } from "./util";

const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_BYTES = 16 * 1024;
/** Bytes per pixel for the allowed colour types at 8 bits per channel. */
const BPP: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

let table: Uint32Array | undefined;
export function crc32(bytes: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const b of bytes) c = table[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

export function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

const bad = (msg: string) => new ApiError(400, "bad_skin", msg);

async function inflateExactly(data: Uint8Array, expected: number): Promise<Uint8Array> {
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
  const out = new Uint8Array(expected);
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    // Never buffer more than the image can legitimately hold: a tiny file must not expand into a PNG bomb.
    if (n + value.length > expected) { await reader.cancel(); throw bad("The image data is larger than its header says."); }
    out.set(value, n);
    n += value.length;
  }
  if (n !== expected) throw bad("The image data is incomplete.");
  return out;
}

/**
 * Validates an uploaded skin and returns a clean copy. Yggdrasil requires this: a PNG can carry other data
 * (metadata chunks, bytes after IEND) and clients must never receive that. We read the dimensions first,
 * check every CRC, keep only the chunks needed to draw the image, prove the pixel data inflates to exactly
 * the size the header promises, and rebuild the file.
 */
export async function sanitizeSkinPng(input: Uint8Array): Promise<{ png: Uint8Array; width: number; height: number }> {
  if (input.length > MAX_BYTES) throw new ApiError(413, "skin_too_large", "Skin file is too large (16 KB max).");
  if (input.length < 45 || !SIG.every((b, i) => input[i] === b)) throw bad("That file is not a PNG image.");
  const v = new DataView(input.buffer, input.byteOffset, input.byteLength);

  let pos = 8;
  let ihdr: Uint8Array | undefined;
  let plte: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idat: Uint8Array[] = [];
  let sawEnd = false;
  while (pos + 12 <= input.length && !sawEnd) {
    const len = v.getUint32(pos);
    if (len > input.length - pos - 12) throw bad("The PNG is truncated or corrupt.");
    const type = String.fromCharCode(...input.subarray(pos + 4, pos + 8));
    const data = input.subarray(pos + 8, pos + 8 + len);
    if (crc32(input.subarray(pos + 4, pos + 8 + len)) !== v.getUint32(pos + 8 + len)) throw bad("The PNG is corrupt (bad checksum).");
    if (!ihdr && type !== "IHDR") throw bad("The PNG header is missing.");
    switch (type) {
      case "IHDR":
        if (ihdr || len !== 13) throw bad("The PNG header is invalid.");
        ihdr = data;
        break;
      case "PLTE": plte = data; break;
      case "tRNS": trns = data; break;
      case "IDAT": idat.push(data); break;
      case "IEND": sawEnd = true; break;
      default:
        // Critical chunks we do not understand make the file undecodable; ancillary ones (lowercase first letter) are dropped.
        if ((type.charCodeAt(0) & 0x20) === 0) throw bad("The PNG uses an unsupported feature.");
    }
    pos += 12 + len;
  }
  if (!ihdr || !sawEnd || idat.length === 0) throw bad("The PNG is incomplete.");

  const h = new DataView(ihdr.buffer, ihdr.byteOffset, 13);
  const width = h.getUint32(0);
  const height = h.getUint32(4);
  const [depth, colour, compression, filter, interlace] = [ihdr[8]!, ihdr[9]!, ihdr[10]!, ihdr[11]!, ihdr[12]!];
  if (width !== 64 || (height !== 64 && height !== 32)) throw new ApiError(400, "bad_skin_size", `Skins must be 64x64 (or legacy 64x32). This one is ${width}x${height}.`);
  if (depth !== 8 || !(colour in BPP)) throw bad("Save the skin as an 8-bit PNG (RGBA).");
  if (compression !== 0 || filter !== 0) throw bad("The PNG uses an unsupported method.");
  if (interlace !== 0) throw bad("Interlaced PNGs are not supported. Re-save it without interlacing.");
  if (colour === 3 && !plte) throw bad("The PNG palette is missing.");

  const stride = 1 + width * BPP[colour]!;
  let raw: Uint8Array;
  try {
    raw = await inflateExactly(concat(idat), stride * height);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw bad("The PNG image data is corrupt.");
  }
  for (let y = 0; y < height; y++) if (raw[y * stride]! > 4) throw bad("The PNG image data is corrupt.");

  const parts = [new Uint8Array(SIG), chunk("IHDR", ihdr)];
  if (plte) parts.push(chunk("PLTE", plte));
  if (trns) parts.push(chunk("tRNS", trns));
  parts.push(chunk("IDAT", concat(idat)), chunk("IEND", new Uint8Array(0)));
  return { png: concat(parts), width, height };
}

/** Test and tooling helper: builds a valid RGBA PNG from raw pixel bytes. */
export async function encodePng(width: number, height: number, rgba: Uint8Array, extraChunks: Uint8Array[] = []): Promise<Uint8Array> {
  const rows = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) rows.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (1 + width * 4) + 1);
  const z = new Uint8Array(await new Response(new Blob([rows]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width); v.setUint32(4, height); ihdr[8] = 8; ihdr[9] = 6;
  return concat([new Uint8Array(SIG), chunk("IHDR", ihdr), ...extraChunks, chunk("IDAT", z), chunk("IEND", new Uint8Array(0))]);
}
