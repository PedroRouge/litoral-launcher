import type { CfKind, InstalledMod, ModUpdate, MrInstalledMod } from "./types";

/** One installed file, whichever catalog it came from. */
export interface ModRow {
  key: string;
  source: "curseforge" | "modrinth";
  id: string;
  name: string;
  fileName: string;
  folder: string;
  kind: CfKind;
  dependency: boolean;
  update: { versionId: string; label: string } | null;
}

const kindOf = (folder: string): CfKind => (folder === "resourcepacks" ? "resourcepacks" : folder === "shaderpacks" ? "shaders" : "mods");

export function modRows(cf: InstalledMod[], mr: MrInstalledMod[], cfUpdates: ModUpdate[]): ModRow[] {
  const fromCf: ModRow[] = cf.map((m) => {
    const u = cfUpdates.find((x) => x.projectId === m.projectId);
    return {
      key: `cf-${m.projectId}`,
      source: "curseforge",
      id: String(m.projectId),
      name: m.projectName,
      fileName: m.fileName,
      folder: m.folder,
      kind: kindOf(m.folder),
      dependency: m.autoDependency,
      update: u ? { versionId: String(u.newFileId), label: u.newFileName } : null,
    };
  });
  const fromMr: ModRow[] = mr.map((m) => ({
    key: `mr-${m.projectId}`,
    source: "modrinth",
    id: m.projectId,
    name: m.name,
    fileName: m.fileName,
    folder: m.folder,
    kind: kindOf(m.folder),
    dependency: m.autoDependency,
    update: m.updateVersionId ? { versionId: m.updateVersionId, label: m.updateName ?? "" } : null,
  }));
  // Outdated files first, so they are seen without scrolling.
  return [...fromCf, ...fromMr].sort((a, b) => Number(b.update !== null) - Number(a.update !== null) || a.name.localeCompare(b.name));
}
