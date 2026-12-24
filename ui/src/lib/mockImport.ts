/**
 * Browser preview of importing from other launchers. `sessionStorage.mockImport` = `empty`, `space`,
 * `warning` or `fail` shows each case.
 */
import type { ImportCandidate, ImportPreview, ImportResult, ImportScan, InstallProgress, Instance } from "./types";

const GB = 1_073_741_824;
const mode = () => window.sessionStorage.getItem("mockImport");

const CANDIDATES: ImportCandidate[] = [
  { source: "prism", name: "Vanilla Plus", mcVersion: "1.21.1", loader: "fabric", loaderVersion: "0.16.10", path: "C:\\Users\\Player\\AppData\\Roaming\\PrismLauncher\\instances\\vanilla-plus", origin: "C:\\Users\\Player\\AppData\\Roaming\\PrismLauncher", ramMb: 4096, problem: null },
  { source: "curseforge", name: "All the Mods 10", mcVersion: "1.21.1", loader: "neoforge", loaderVersion: "21.1.172", path: "C:\\Users\\Player\\curseforge\\minecraft\\Instances\\All the Mods 10", origin: "C:\\Users\\Player\\curseforge\\minecraft\\Instances", ramMb: 8192, problem: null },
  { source: "modrinth", name: "Quilt survival", mcVersion: "1.20.1", loader: "quilt", loaderVersion: "0.27.1", path: "C:\\Users\\Player\\AppData\\Roaming\\ModrinthApp\\profiles\\Quilt survival", origin: "C:\\Users\\Player\\AppData\\Roaming\\ModrinthApp", ramMb: null, problem: null },
  { source: "multimc", name: "Old LiteLoader", mcVersion: "1.12.2", loader: "vanilla", loaderVersion: null, path: "D:\\MultiMC\\instances\\lite", origin: "D:\\MultiMC", ramMb: null, problem: "unsupported_loader" },
];

interface Host {
  delay: (ms: number) => Promise<void>;
  emit: (p: InstallProgress) => void;
  add: (i: Instance) => void;
  /** Starts a cancellable install and returns the step that waits and throws once cancelled. */
  begin: () => (ms: number) => Promise<void>;
}

export function createMockImport(host: Host) {
  const find = (origin: string, path: string) => {
    const c = CANDIDATES.find((x) => x.origin === origin && x.path === path);
    if (!c) throw new Error("import_not_found: that instance is no longer there");
    return c;
  };
  return {
    scan: async (folder?: string): Promise<ImportScan> => {
      await host.delay(600);
      if (mode() === "empty") return { candidates: [], warnings: [] };
      const list = folder ? CANDIDATES.filter((c) => c.path.startsWith(folder)) : CANDIDATES;
      return { candidates: structuredClone(list), warnings: mode() === "warning" ? ["C:\\Users\\Player\\AppData\\Roaming\\ModrinthApp\\app.db: database is locked"] : [] };
    },
    preview: async (origin: string, path: string): Promise<ImportPreview> => {
      find(origin, path);
      await host.delay(500);
      const full = mode() === "space";
      return { files: 2184, bytes: 3.2 * GB, freeBytes: full ? GB : 180 * GB, enoughSpace: !full, worlds: 3, mods: 142, skipped: [] };
    },
    run: async (origin: string, path: string, name?: string): Promise<ImportResult> => {
      const c = find(origin, path);
      if (c.problem) throw new Error(`import_unsupported: "${c.name}" uses a version or mod loader this launcher does not support`);
      if (mode() === "space") throw new Error("import_no_space: not enough disk space: 3789 MB are needed");
      const step = host.begin();
      const total = 2184;
      for (let i = 1; i <= 20; i++) {
        await step(160);
        if (mode() === "fail" && i === 8) throw new Error("import_unreadable: could not read saves/World/level.dat (close the other launcher and the game)");
        host.emit({ instanceId: null, stage: "import", progress: i / 20, message: `Copying files ${Math.round((total * i) / 20)}/${total}` });
      }
      const instance: Instance = {
        id: `imported-${Math.random().toString(36).slice(2, 6)}`,
        name: name?.trim() || c.name,
        fullName: name?.trim() || c.name,
        mcVersion: c.mcVersion,
        loader: c.loader,
        loaderVersion: c.loaderVersion,
        ramMb: c.ramMb ?? 4096,
        modCount: 142,
        lastPlayedAt: null,
        playtimeMin: 0,
        scene: c.loader === "neoforge" ? "atm" : c.loader === "forge" ? "gear" : c.loader === "vanilla" ? "forest" : "castle",
      };
      host.add(instance);
      host.emit({ instanceId: instance.id, stage: "done", progress: 1, message: "Instance imported" });
      return { instance, files: total, bytes: 3.2 * GB, skipped: [] };
    },
  };
}
