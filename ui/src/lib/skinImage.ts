/** Decoded skin sheets kept in memory, so a head that was seen once paints in the same frame. */
const MAX = 256;
const images = new Map<string, HTMLImageElement>();

export function skinImage(src: string): HTMLImageElement {
  let img = images.get(src);
  if (!img) {
    if (images.size >= MAX) images.clear();
    img = new Image();
    img.src = src;
    images.set(src, img);
  }
  return img;
}

/** A skin sheet with a head in it, already decoded. */
export const skinReady = (img: HTMLImageElement): boolean => img.complete && img.naturalWidth >= 64 && img.naturalHeight >= 32;
