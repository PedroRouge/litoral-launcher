/** Simulated panel data of a running server, for the browser preview. */
import type { PlayerAction, ServerStats } from "./types";

let players = [
  { name: "Alex_Lit", op: true },
  { name: "Sami", op: false },
  { name: "Nico_77", op: false },
];
const since = new Map<string, number>();
let lastCopyMs: number | null = null;

export const mockPanel = {
  stats(id: string): ServerStats {
    const now = Date.now();
    const start = since.get(id) ?? now - 4_980_000;
    since.set(id, start);
    return {
      players: players.map((p) => ({ ...p })),
      memoryMb: 1420,
      uptimeMs: now - start,
      tickMs: 8.4,
      tps: 20,
      lagWarnings: 1,
      lastLagMs: 2350,
      lastCopyMs,
      copyError: null,
      copying: false,
    };
  },
  act(action: PlayerAction, name: string): void {
    if (action === "kick") players = players.filter((p) => p.name !== name);
    else players = players.map((p) => (p.name === name ? { ...p, op: action === "op" } : p));
  },
  copy(): number {
    lastCopyMs = Date.now();
    return 1;
  },
};
