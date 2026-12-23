/** Simulated progress of a server install, for the browser preview. */
import type { InstallProgress, InstallStage } from "./types";

type Step = [stage: InstallStage, message: string, total: number];

export const VANILLA_STEPS: Step[] = [["server", "Downloading server", 6]];
export const START_STEPS: Step[] = [["java", "Downloading Java", 6], ["loader", "Downloading loader", 4]];
export const MODDED_STEPS: Step[] = [...VANILLA_STEPS, ["java", "Downloading Java", 8], ["loader", "Downloading loader", 6], ["mods", "Copying mods", 8], ["configs", "Copying configs", 4]];

export async function serverInstall(
  steps: Step[],
  delay: (ms: number) => Promise<unknown>,
  emit: (p: Omit<InstallProgress, "instanceId">) => void,
): Promise<void> {
  const all = steps.reduce((n, [, , total]) => n + total, 0);
  let done = 0;
  for (const [stage, message, total] of steps) {
    for (let i = 1; i <= total; i++) {
      await delay(250);
      done += 1;
      emit({ stage, progress: done / all, message: `${message} ${i}/${total}` });
    }
  }
}
