/** Simulated plugin servers, schedules and fixes, for the browser preview. */
import { mockDiagnosis, mockRamAdvice } from "./mockHelp";
import type {
  CrashFix,
  FixResult,
  Instance,
  ServerInfo,
  ServerPlugin,
  ServerSchedule,
  ServerScheduleView,
  ServerSoftware,
  SoftwareBuild,
  SoftwareUpdate,
  TargetKind,
} from "./types";

/** What the extras need to know about the rest of the preview. */
export interface ExtrasHost {
  instances: () => Instance[];
  setInstanceRam: (id: string, ramMb: number) => void;
  setServerRam: (id: string, ramMb: number) => void;
  /** The server was started once, so it has a world and logs. */
  hasRun: (id: string) => boolean;
  totalRamMb: number;
}

/** Newest known build of a server software for a Minecraft version (one table for the selector, the card and updates). */
export function latestBuild(software: ServerSoftware, mcVersion: string): SoftwareBuild {
  const stable = mcVersion !== "26.1.2";
  return { software, mcVersion, build: software === "paper" ? 133 : 2329, channel: stable ? "stable" : software === "paper" ? "beta" : "experimental", stable };
}

/** Same rule as `more_memory` in launcher-core: grow by half or to the recommendation, within the budget, never down. */
export function memoryAfterOom(currentMb: number, recommendedMb: number, budgetMb: number): number | null {
  const grown = Math.max(Math.floor((currentMb + Math.floor(currentMb / 2)) / 256) * 256, recommendedMb);
  const next = Math.min(grown, budgetMb);
  return next >= currentMb + 256 ? next : null;
}

const VERSIONS = ["26.1.2", "1.21.11", "1.21.4", "1.21.1", "1.20.4", "1.20.1"];

const DEFAULT_SCHEDULE: ServerSchedule = {
  restartMode: "off",
  restartTimes: [],
  restartEveryHours: 6,
  warnMinutes: [10, 5, 1],
  backupBeforeRestart: true,
  backupTimes: [],
  keepAuto: 5,
  maxAgeDays: 0,
};

/** The next of these local "HH:MM" times. */
function nextAt(times: string[], now: number): number | null {
  const found = times.flatMap((t) => {
    const [h, m] = t.split(":").map(Number);
    return [0, 1].map((days) => {
      const d = new Date(now);
      d.setDate(d.getDate() + days);
      d.setHours(h!, m!, 0, 0);
      return d.getTime();
    });
  });
  const later = found.filter((t) => t > now);
  return later.length ? Math.min(...later) : null;
}

export function createMockServerExtras(servers: () => ServerInfo[], fail: (command: string) => void, host: ExtrasHost) {
  const schedules = new Map<string, ServerSchedule>();
  const plugins = new Map<string, ServerPlugin[]>();
  const applied = new Set<string>();

  const server = (id: string): ServerInfo => {
    const s = servers().find((x) => x.id === id);
    if (!s) throw new Error(`Server ${id} not found`);
    return s;
  };
  const stopped = (id: string): ServerInfo => {
    const s = server(id);
    if (s.status !== "stopped") throw new Error("Stop the server first");
    return s;
  };
  const list = (id: string): ServerPlugin[] => {
    const s = server(id);
    if (!s.software || s.software === "vanilla") throw new Error("invalid: only Paper and Purpur servers run plugins");
    const found = plugins.get(id) ?? [{ file: "EssentialsX-2.21.jar", name: "Essentials", version: "2.21", enabled: true, size: 1_850_000 }];
    plugins.set(id, found);
    return found;
  };
  const view = (id: string): ServerScheduleView => {
    const s = server(id);
    const schedule = schedules.get(id) ?? { ...DEFAULT_SCHEDULE };
    const up = s.status === "running";
    const now = Date.now();
    const restart = schedule.restartMode === "daily" ? nextAt(schedule.restartTimes, now) : schedule.restartMode === "interval" ? now + schedule.restartEveryHours * 3_600_000 : null;
    return { schedule: structuredClone(schedule), nextRestartMs: up ? restart : null, nextBackupMs: up ? nextAt(schedule.backupTimes, now) : null };
  };
  const latest = latestBuild;

  const extras = {
    serverSoftwareVersions: async (_software: ServerSoftware): Promise<string[]> => {
      fail("server_software_versions");
      return [...VERSIONS];
    },
    serverSoftwareBuild: async (software: ServerSoftware, mcVersion: string): Promise<SoftwareBuild> => latest(software, mcVersion),
    serverSoftwareUpdate: async (id: string, mcVersion: string | null, allowExperimental: boolean): Promise<SoftwareUpdate> => {
      fail("server_software_update");
      const s = stopped(id);
      const software = s.software ?? "vanilla";
      if (software === "vanilla") throw new Error("invalid: only Paper and Purpur servers are updated from here");
      const next = latest(software, mcVersion ?? s.mcVersion);
      const from = { fromVersion: s.mcVersion, fromBuild: s.softwareBuild ?? null };
      const updated = from.fromVersion !== next.mcVersion || (from.fromBuild ?? 0) < next.build;
      if (updated && !next.stable && !allowExperimental) throw new Error(`experimental_build: the newest build for Minecraft ${next.mcVersion} is ${next.channel}`);
      if (updated) Object.assign(s, { mcVersion: next.mcVersion, softwareBuild: next.build });
      return { updated, ...from, toVersion: next.mcVersion, toBuild: next.build, channel: next.channel, backups: updated && host.hasRun(id) ? 1 : 0 };
    },
    serverPluginsList: async (id: string): Promise<ServerPlugin[]> => structuredClone(list(id)),
    serverPluginAdd: async (id: string): Promise<ServerPlugin | null> => {
      stopped(id);
      const file = "ExamplePlugin.jar";
      const added = { file, name: file.replace(/\.jar$/i, ""), version: null, enabled: true, size: 500_000 };
      plugins.set(id, [...list(id).filter((p) => p.file !== file), added]);
      return { ...added };
    },
    serverPluginSetEnabled: async (id: string, file: string, enabled: boolean): Promise<ServerPlugin> => {
      stopped(id);
      const p = list(id).find((x) => x.file === file);
      if (!p) throw new Error(`plugin ${file} not found`);
      const jar = p.file.replace(/\.disabled$/, "");
      Object.assign(p, { enabled, file: enabled ? jar : `${jar}.disabled` });
      return { ...p };
    },
    serverPluginRemove: async (id: string, file: string): Promise<void> => {
      stopped(id);
      plugins.set(id, list(id).filter((p) => p.file !== file));
    },
    serverPluginsOpen: async (id: string): Promise<void> => {
      list(id);
    },
    serverScheduleGet: async (id: string): Promise<ServerScheduleView> => view(id),
    serverScheduleSet: async (id: string, schedule: ServerSchedule): Promise<ServerScheduleView> => {
      fail("server_schedule_set");
      server(id);
      if (schedule.restartMode === "daily" && !schedule.restartTimes.length) throw new Error("invalid_schedule: choose at least one time of day");
      schedules.set(id, structuredClone(schedule));
      return view(id);
    },
    diagnoseFixes: async (kind: TargetKind, id: string, _lines: string[]): Promise<CrashFix[]> => {
      fail("diagnose_fixes");
      const target = kind === "server" ? server(id) : host.instances().find((i) => i.id === id);
      if (!target) throw new Error(`${kind === "server" ? "Server" : "Instance"} ${id} not found`);
      if (kind === "server" && !host.hasRun(id)) return [];
      // One fix per finding of `mockDiagnosis`, worked out from the real numbers of this target.
      const found = mockDiagnosis(kind, target.loader === "vanilla").findings;
      const fixes: CrashFix[] = [];
      for (const f of found) {
        if (f.cause === "client_only_on_server") {
          fixes.push({ id: "client_only_on_server:client-only", cause: f.cause, action: { kind: "disable_mods", files: f.mods } });
        } else if (f.cause === "missing_dependency") {
          fixes.push({ id: "missing_dependency:curios", cause: f.cause, action: { kind: "install_dependency", modId: "curios", projectId: "vvuO3ImH", title: "Curios API", versionId: "mock", version: "9.0.0" } });
        } else if (f.cause === "out_of_memory") {
          const mods = kind === "server" ? host.instances().find((i) => i.id === (target as ServerInfo).sourceInstanceId)?.modCount ?? 0 : (target as Instance).modCount;
          const a = mockRamAdvice(host.totalRamMb, mods, target.ramMb, null);
          const ramMb = memoryAfterOom(target.ramMb, a.recommendedMb, a.budgetMb);
          // Nothing left to give: no button, the text suggests lowering the view distance instead.
          if (ramMb !== null) fixes.push({ id: "out_of_memory:memory", cause: f.cause, action: { kind: "set_memory", ramMb, currentMb: target.ramMb } });
        }
      }
      return fixes.filter((x) => !applied.has(`${id}:${x.id}`));
    },
    applyFix: async (kind: TargetKind, id: string, fixId: string, _lines: string[]): Promise<FixResult> => {
      fail("apply_fix");
      const found = (await extras.diagnoseFixes(kind, id, [])).find((f) => f.id === fixId);
      if (!found) throw new Error("fix_outdated: this problem changed, look at the diagnosis again");
      if (found.action.kind === "set_memory") {
        if (kind === "server") host.setServerRam(id, found.action.ramMb);
        else host.setInstanceRam(id, found.action.ramMb);
      }
      applied.add(`${id}:${fixId}`);
      return { fix: found, changed: found.action.kind === "disable_mods" ? found.action.files.map((f) => `mods/${f}.disabled`) : [] };
    },
  };
  return extras;
}
