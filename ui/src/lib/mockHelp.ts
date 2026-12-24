import type { CrashReport, RamAdvice, TargetKind } from "./types";

/** Simulated diagnosis for the browser preview. A vanilla target shows the "not recognized" state. */
export function mockDiagnosis(kind: TargetKind, unknown: boolean): CrashReport {
  if (unknown) {
    return {
      findings: [],
      keyLines:
        kind === "server"
          ? ["[Server thread/ERROR]: Encountered an unexpected exception", "java.lang.IllegalStateException: Ticking entity failed", "Caused by: java.lang.NullPointerException"]
          : ["[Render thread/ERROR]: Unreported exception thrown!", "java.lang.IllegalStateException: Rendering item failed", "Caused by: java.lang.NullPointerException"],
      sources: ["latest.log"],
    };
  }
  const sources = kind === "server" ? ["latest.log"] : ["crash-2026-07-20_21.04.11-fml.txt", "latest.log"];
  if (kind === "server") {
    return {
      sources,
      keyLines: [],
      findings: [{ cause: "client_only_on_server", mods: ["sodium-neoforge-0.6.13.jar"], requiredBy: [], javaNeeded: null, evidence: ["Attempted to load class net/minecraft/client/gui/screens/Screen for invalid dist DEDICATED_SERVER"] }],
    };
  }
  return {
    sources,
    keyLines: [],
    findings: [
      { cause: "out_of_memory", mods: [], requiredBy: [], javaNeeded: null, evidence: ["java.lang.OutOfMemoryError: Java heap space"] },
      { cause: "missing_dependency", mods: ["curios"], requiredBy: ["artifacts"], javaNeeded: null, evidence: ["Mod ID: 'curios', Requested by: 'artifacts', Expected range: '[9,)', Actual version: '[MISSING]'"] },
    ],
  };
}

export function mockRamAdvice(totalMb: number, modCount: number, currentMb: number, partner: { id: string; name: string; ramMb: number } | null): RamAdvice {
  const need = modCount === 0 ? 3072 : modCount < 50 ? 4096 : modCount < 150 ? 6144 : modCount < 300 ? 8192 : 12288;
  const budgetMb = totalMb - (totalMb >= 15 * 1024 ? 4096 : 3072);
  const recommendedMb = Math.min(need, budgetMb, Math.floor((totalMb * 2) / 3 / 256) * 256);
  const togetherMb = partner ? Math.max(2048, Math.min(recommendedMb, Math.max(budgetMb - partner.ramMb, budgetMb / 2))) : recommendedMb;
  return {
    totalMb,
    modCount,
    currentMb,
    recommendedMb,
    togetherMb,
    budgetMb,
    partnerId: partner?.id ?? null,
    partnerName: partner?.name ?? null,
    partnerMb: partner?.ramMb ?? null,
    over: !!partner && currentMb + partner.ramMb > budgetMb,
  };
}
