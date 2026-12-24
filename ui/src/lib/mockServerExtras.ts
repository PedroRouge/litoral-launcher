/** Simulated plugin servers, schedules and fixes, for the browser preview. */
import type {
  CrashFix,
  FixResult,
  ServerInfo,
  ServerPlugin,
  ServerSchedule,
  ServerScheduleView,
  ServerSoftware,
  SoftwareBuild,
  SoftwareUpdate,
  TargetKind,
} from "./types";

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

export function createMockServerExtras(servers: () => ServerInfo[], fail: (command: string) => void) {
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
  const latest = (software: ServerSoftware, mcVersion: string): SoftwareBuild => {
    const stable = mcVersion !== "26.1.2";
    return { software, mcVersion, build: software === "paper" ? 133 : 2329, channel: stable ? "stable" : software === "paper" ? "beta" : "experimental", stable };
  };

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
      return { updated, ...from, toVersion: next.mcVersion, toBuild: next.build, channel: next.channel, backups: updated ? 1 : 0 };
    },
    serverPluginsList: async (id: string): Promise<ServerPlugin[]> => structuredClone(list(id)),
    serverPluginAdd: async (id: string, path: string): Promise<ServerPlugin> => {
      stopped(id);
      const file = path.split(/[\\/]/).pop() ?? path;
      if (!file.toLowerCase().endsWith(".jar")) throw new Error("not_a_plugin: choose a Paper, Spigot or Bukkit plugin (.jar)");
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
      // Matches the findings of `mockDiagnosis`.
      const fixes: CrashFix[] =
        kind === "server"
          ? [{ id: "client_only_on_server:client-only", cause: "client_only_on_server", action: { kind: "disable_mods", files: ["sodium-neoforge-0.6.13.jar"] } }]
          : [
              { id: "out_of_memory:memory", cause: "out_of_memory", action: { kind: "set_memory", ramMb: 6144, currentMb: 4096 } },
              { id: "missing_dependency:curios", cause: "missing_dependency", action: { kind: "install_dependency", modId: "curios", projectId: "vvuO3ImH", title: "Curios API", versionId: "mock", version: "9.0.0" } },
            ];
      return fixes.filter((f) => !applied.has(`${id}:${f.id}`));
    },
    applyFix: async (kind: TargetKind, id: string, fixId: string, _lines: string[]): Promise<FixResult> => {
      fail("apply_fix");
      const found = (await extras.diagnoseFixes(kind, id, [])).find((f) => f.id === fixId);
      if (!found) throw new Error("fix_outdated: this problem changed, look at the diagnosis again");
      applied.add(`${id}:${fixId}`);
      return { fix: found, changed: found.action.kind === "disable_mods" ? found.action.files.map((f) => `mods/${f}.disabled`) : [] };
    },
  };
  return extras;
}
