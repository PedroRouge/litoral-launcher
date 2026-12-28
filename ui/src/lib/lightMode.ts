import { useEffect, useRef, useSyncExternalStore } from "react";

/**
 * "Light mode" for weak PCs (2 GB of RAM, dual-core): no blur, no decorative motion, slower polling.
 * Kept apart from the launcher settings (which live in Rust): it only changes how the UI paints and ticks.
 */
const KEY = "mcl.lightmode.v1";
/** Polling intervals are multiplied by this while light mode is on. */
export const LIGHT_POLL_FACTOR = 3;
/** Presence ping: fixed, never stretched. The server marks a friend offline after 200 s without one. */
export const PRESENCE_MS = 120_000;

interface Probe { deviceMemory?: number; hardwareConcurrency?: number }
interface Store { getItem(key: string): string | null; setItem(key: string, value: string): void }

/**
 * A machine that small starts in light mode; the player can still turn it off.
 * Memory is <= 4 because browsers round and cap deviceMemory (WebView2 reports 4 for 3 GB), and the
 * backend treats up to 3 GB as low-end.
 */
export function detectWeakDevice(nav: Probe | undefined): boolean {
  if (!nav) return false;
  const mem = nav.deviceMemory;
  const cores = nav.hardwareConcurrency;
  return (typeof mem === "number" && mem > 0 && mem <= 4) || (typeof cores === "number" && cores > 0 && cores <= 2);
}

/** The saved choice wins; with none, the hardware decides. */
export function resolveLightMode(store: Pick<Store, "getItem"> | null, nav: Probe | undefined): boolean {
  try {
    const saved = store?.getItem(KEY);
    if (saved === "1") return true;
    if (saved === "0") return false;
  } catch {
    // Storage blocked: fall through to the hardware guess.
  }
  return detectWeakDevice(nav);
}

/** Interval for a poll: stretched while light mode is on. */
export function scaleMs(baseMs: number, light: boolean): number {
  return light ? baseMs * LIGHT_POLL_FACTOR : baseMs;
}

const hasWindow = typeof window !== "undefined";
let current = hasWindow ? resolveLightMode(window.localStorage, window.navigator as Probe) : false;
const listeners = new Set<() => void>();

function paint(on: boolean) {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("light-mode", on);
}
paint(current);

export function isLightMode(): boolean { return current; }
export function pollMs(baseMs: number): number { return scaleMs(baseMs, current); }

export function setLightMode(on: boolean) {
  current = on;
  try { window.localStorage.setItem(KEY, on ? "1" : "0"); } catch { /* the choice lasts for this session */ }
  paint(on);
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

export function useLightMode(): [boolean, (on: boolean) => void] {
  return [useSyncExternalStore(subscribe, isLightMode, isLightMode), setLightMode];
}

/**
 * Runs `fn` every `baseMs` (x3 in light mode), only while the window is visible. Re-arms when the mode flips.
 * `fn` is read through a ref, so a new closure never resets the timer.
 */
export function usePolling(fn: () => void, baseMs: number, enabled = true) {
  const [light] = useLightMode();
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!enabled) return;
    const tick = () => { if (!document.hidden) ref.current(); };
    const id = window.setInterval(tick, scaleMs(baseMs, light));
    // Coming back to the window refreshes at once instead of waiting out the interval.
    document.addEventListener("visibilitychange", tick);
    return () => { window.clearInterval(id); document.removeEventListener("visibilitychange", tick); };
  }, [baseMs, light, enabled]);
}
