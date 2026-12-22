export const RAM_MIN_MB = 2048;
export const RAM_STEP_MB = 512;
/** Memory always left to the OS and the launcher. */
export const RAM_RESERVE_MB = 2048;

/** Highest value a slider may reach: system total minus the reserve, never below the minimum. */
export function ramCapMb(totalMb: number): number {
  const whole = Math.floor(totalMb / 1024) * 1024;
  return Math.max(RAM_MIN_MB + RAM_STEP_MB, whole - RAM_RESERVE_MB);
}
