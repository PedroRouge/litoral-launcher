/** A 64x64 skin sheet drawn on the fly, for the browser preview's simulated friends. */
export function mockSkin(): string | null {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  const fill = (color: string, x: number, y: number, w: number, h: number) => {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  };
  // Face (8,8 to 16,16): green hood, eyes and mouth.
  fill("#e2b48c", 8, 8, 8, 8);
  fill("#1f7a5a", 8, 8, 8, 2);
  fill("#1f7a5a", 8, 10, 1, 4);
  fill("#1f7a5a", 15, 10, 1, 4);
  fill("#1c2a4a", 10, 12, 1, 1);
  fill("#1c2a4a", 13, 12, 1, 1);
  fill("#7a3f33", 11, 14, 2, 1);
  return c.toDataURL("image/png");
}
