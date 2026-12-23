/** Browser preview only: makes the mock installs obey pause and cancel like the backend does. */
let paused = false;
let cancelled = false;

const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

export const mockControl = {
  begin(): void {
    paused = false;
    cancelled = false;
  },
  pause(on: boolean): void {
    paused = on;
  },
  cancel(): void {
    cancelled = true;
  },
  /** One slice of fake work. */
  async step(ms: number): Promise<void> {
    await wait(ms);
    while (paused && !cancelled) await wait(120);
    if (cancelled) throw new Error("cancelled: the download was cancelled");
  },
};
