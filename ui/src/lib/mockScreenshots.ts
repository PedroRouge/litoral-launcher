/** Browser preview of the screenshot gallery. `sessionStorage.mockShots` = `empty` or `fail`. */
import type { Screenshot } from "./types";

const mode = () => window.sessionStorage.getItem("mockShots");

/** A flat landscape as a data URL, the same kind of address the app returns. */
function picture(seed: number, w: number, h: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext("2d");
  if (!g) return "";
  g.fillStyle = `hsl(${200 + seed * 9} 45% 62%)`;
  g.fillRect(0, 0, w, h);
  for (let x = 0; x < 16; x++) {
    const top = h * (0.45 + 0.2 * Math.abs(Math.sin(seed + x * 0.7)));
    g.fillStyle = `hsl(${90 + seed * 6} 38% ${28 + (x % 3) * 4}%)`;
    g.fillRect((x * w) / 16, top, w / 16 + 1, h - top);
  }
  return canvas.toDataURL("image/jpeg", 0.8);
}

const byInstance = new Map<string, Screenshot[]>();
const shots = (instanceId: string): Screenshot[] => {
  let list = byInstance.get(instanceId);
  if (!list) {
    const now = Math.floor(Date.now() / 1000);
    list = Array.from({ length: 9 }, (_, i) => ({ name: `2026-12-${String(20 - i).padStart(2, "0")}_18.30.0${i}.png`, size: 1_400_000 + i * 90_000, taken: now - i * 86_400 }));
    byInstance.set(instanceId, list);
  }
  return list;
};

const seedOf = (instanceId: string, name: string): number => {
  const i = shots(instanceId).findIndex((s) => s.name === name);
  if (i < 0 || mode() === "fail") throw new Error(`not found: screenshot ${name}`);
  return Number(name.slice(8, 10));
};

export const mockScreenshots = {
  list: async (instanceId: string): Promise<Screenshot[]> => (mode() === "empty" ? [] : structuredClone(shots(instanceId))),
  thumbnail: async (instanceId: string, name: string): Promise<string> => picture(seedOf(instanceId, name), 384, 216),
  image: async (instanceId: string, name: string): Promise<string> => picture(seedOf(instanceId, name), 1280, 720),
  remove: async (instanceId: string, name: string): Promise<void> => {
    seedOf(instanceId, name);
    byInstance.set(instanceId, shots(instanceId).filter((s) => s.name !== name));
  },
  open: async (_instanceId: string): Promise<void> => undefined,
};
