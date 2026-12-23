/** Browser preview only: mod updates, mod backups, modpack updates and server world backups. */
import { mockControl } from "./mockControl";
import type { ModBackup, MrInstalledMod, MrUpdateResult, Orphan, PackStatus, PackUpdateResult, WorldBackup } from "./types";

export interface MockUpdateDeps {
  devFail: (cmd: string) => void;
  delay: (ms: number) => Promise<void>;
  progress: (instanceId: string, progress: number, message: string) => void;
}

export function createMockUpdates({ devFail, delay, progress }: MockUpdateDeps) {
  let mrMods: MrInstalledMod[] = [
    { projectId: "AANobbMI", versionId: "v1", name: "Sodium", fileName: "sodium-1.0.jar", folder: "mods", autoDependency: false, updateVersionId: "v2", updateName: "1.1.0" },
    { projectId: "gvQqBUqZ", versionId: "v1", name: "Lithium", fileName: "lithium-0.12.jar", folder: "mods", autoDependency: false, updateVersionId: "v2", updateName: "0.13" },
  ];
  const modBackups: ModBackup[] = [];
  /** What each backup puts back in the Modrinth list. */
  const saved = new Map<string, MrInstalledMod[]>();
  let packDone = false;
  const serverCopies: WorldBackup[] = [];

  const saveModBackup = (reason: ModBackup["reason"], names: string[]) => {
    const now = Date.now();
    modBackups.unshift({ id: String(now), createdMs: now, reason, names });
    return String(now);
  };

  return {
    saveModBackup,
    mrList: async (): Promise<MrInstalledMod[]> => structuredClone(mrMods),
    mrRemove: async (_instanceId: string, project: string): Promise<void> => {
      await delay(250);
      devFail("mr_remove");
      const gone = mrMods.find((m) => m.projectId === project);
      if (gone) saved.set(saveModBackup("remove", [gone.name]), [gone]);
      mrMods = mrMods.filter((m) => m.projectId !== project);
    },
    mrUpdateAll: async (instanceId: string): Promise<MrUpdateResult> => {
      mockControl.begin();
      devFail("mr_update_all");
      const todo = mrMods.filter((m) => m.updateVersionId);
      for (const [i, m] of todo.entries()) {
        progress(instanceId, i / todo.length, `${i + 1}/${todo.length} ${m.name}`);
        await mockControl.step(700);
        mrMods = mrMods.map((x) => (x.projectId === m.projectId ? { ...x, versionId: "v2", updateVersionId: null, updateName: null } : x));
      }
      const updated = todo.map((m) => m.name);
      const backupId = updated.length ? saveModBackup("update", updated) : null;
      if (backupId) saved.set(backupId, todo);
      return { updated, failed: [], backupId };
    },
    listModBackups: async (_instanceId: string): Promise<ModBackup[]> => structuredClone(modBackups),
    restoreModBackup: async (_instanceId: string, backupId: string): Promise<number> => {
      await delay(400);
      devFail("cf_restore_mod_backup");
      const i = modBackups.findIndex((b) => b.id === backupId);
      if (i < 0) throw new Error("not found: backup");
      const back = saved.get(backupId) ?? [];
      mrMods = [...mrMods.filter((m) => !back.some((b) => b.projectId === m.projectId)), ...back];
      return modBackups.splice(i, 1)[0]!.names.length;
    },
    orphans: async (_instanceId: string): Promise<Orphan[]> => {
      await delay(250);
      return mrMods.some((m) => m.projectId === "AANobbMI") ? [] : [{ source: "modrinth", id: "gvQqBUqZ", name: "Lithium" }];
    },
    packStatus: async (instanceId: string): Promise<PackStatus | null> => {
      await delay(300);
      devFail("pack_status");
      if (!instanceId.toLowerCase().includes("atm")) return null;
      return { name: "All the Mods 10", version: packDone ? "2.1" : "2.0", updatable: true, available: packDone ? null : { versionId: "21", name: "All the Mods 10-2.1" } };
    },
    packUpdate: async (instanceId: string, _versionId: string): Promise<PackUpdateResult> => {
      mockControl.begin();
      for (let n = 1; n <= 6; n++) {
        progress(instanceId, n / 7, n < 5 ? "Downloading mods" : "Applying the new version");
        await mockControl.step(500);
      }
      devFail("pack_update");
      packDone = true;
      return { version: "2.1", added: 4, updated: 37, removed: 2, kept: ["config/jei/jei-client.ini"], blockedFiles: [], backupId: saveModBackup("update", ["All the Mods 10 2.0"]), worldBackups: 1 };
    },
    serverBackupWorlds: async (_id: string): Promise<string[]> => ["world"],
    serverBackupList: async (_id: string): Promise<WorldBackup[]> => structuredClone(serverCopies),
    serverBackupCreate: async (_id: string, world: string): Promise<WorldBackup> => {
      await delay(500);
      devFail("server_backup_create");
      const now = Date.now();
      const b: WorldBackup = { id: String(now), world, reason: "manual", created: Math.floor(now / 1000), size: 48_200_000 };
      serverCopies.unshift(b);
      return b;
    },
    serverBackupRestore: async (_id: string, backup: string): Promise<WorldBackup> => {
      await delay(600);
      devFail("server_backup_restore");
      const b = serverCopies.find((x) => x.id === backup);
      if (!b) throw new Error("not found: backup");
      return b;
    },
    serverBackupDelete: async (_id: string, backup: string): Promise<void> => {
      await delay(200);
      const i = serverCopies.findIndex((x) => x.id === backup);
      if (i >= 0) serverCopies.splice(i, 1);
    },
  };
}
