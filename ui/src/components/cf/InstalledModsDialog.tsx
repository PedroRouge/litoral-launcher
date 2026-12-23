import { useCallback, useEffect, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { LOADER_LABEL } from "../../lib/format";
import { ipc, isCancelled, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import { modRows } from "../../lib/modRows";
import type { ModRow } from "../../lib/modRows";
import type { Instance, InstalledMod, ModBackup, ModUpdate, MrInstalledMod, Orphan } from "../../lib/types";
import { Button, Dialog } from "../glass/Glass";
import { AlertIcon } from "../glass/Icons";
import { JobProgress } from "./JobProgress";
import { ModBackups } from "./ModBackups";
import { ModList } from "./ModList";

type Load =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; cf: InstalledMod[]; mr: MrInstalledMod[] };

export function InstalledModsDialog({ inst, onClose }: { inst: Instance; onClose: () => void }) {
  const { gameBusy, refreshInstances, notify, job, queued, runInstall } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [data, setData] = useState<Load>({ status: "loading" });
  const [cfUpdates, setCfUpdates] = useState<ModUpdate[]>([]);
  const [backups, setBackups] = useState<ModBackup[]>([]);
  const [orphans, setOrphans] = useState<Orphan[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const title = t(`Mod updates of ${inst.name}`, `Actualización de mods de ${inst.name}`);
  const updating = job?.title === title || queued.some((q) => q.title === title);
  const running = gameBusy(inst.id);
  // Nothing may change the mods folder while the game or a download for this instance is using it.
  const locked = running || updating || busyKey !== null || job?.instanceId === inst.id;

  const load = useCallback(async () => {
    try {
      // The Modrinth update check needs the network; without it the list is still shown.
      const mr = await ipc.mrListInstalled(inst.id, true).catch(() => ipc.mrListInstalled(inst.id, false));
      const cf = await ipc.cfListInstalledMods(inst.id);
      setData({ status: "ready", cf, mr });
      setBackups(await ipc.cfListModBackups(inst.id));
    } catch (e) {
      setData({ status: "error", message: toAppError(e).message });
    }
  }, [inst.id]);
  useEffect(() => { void load(); }, [load]);

  const rows = data.status === "ready" ? modRows(data.cf, data.mr, cfUpdates) : [];
  const outdated = rows.filter((r) => r.update !== null);

  const changed = async () => {
    await load();
    void refreshInstances().catch(() => undefined);
  };

  const check = async () => {
    setChecking(true);
    setErr(null);
    setNote(null);
    const [cf, mr] = await Promise.allSettled([ipc.cfCheckModUpdates(inst.id), ipc.mrListInstalled(inst.id, true)]);
    if (cf.status === "fulfilled") setCfUpdates(cf.value);
    if (mr.status === "fulfilled") setData((d) => (d.status === "ready" ? { ...d, mr: mr.value } : d));
    const failed = [cf, mr].find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) setErr(toAppError(failed.reason).message);
    else if (cf.status === "fulfilled" && mr.status === "fulfilled" && cf.value.length === 0 && !mr.value.some((m) => m.updateVersionId)) {
      setNote(t("Everything is up to date.", "Todo está al día."));
    }
    setChecking(false);
  };

  /** Updates the given rows as one queued download. */
  const update = async (targets: ModRow[]) => {
    setErr(null);
    setNote(null);
    const cfIds = targets.filter((r) => r.source === "curseforge").map((r) => Number(r.id));
    const mr = targets.filter((r) => r.source === "modrinth");
    const allMr = mr.length > 1 && mr.length === outdated.filter((r) => r.source === "modrinth").length;
    try {
      const out = await runInstall(title, false, inst.id, async () => {
        const updated: string[] = [];
        const failed: string[] = [];
        if (cfIds.length > 0) {
          const r = await ipc.cfUpdateMods(inst.id, cfIds);
          for (const o of r.outcomes) (o.updated ? updated : failed).push(o.updated ? o.projectName : `${o.projectName}: ${o.reason ?? "?"}`);
        }
        if (allMr) {
          const r = await ipc.mrUpdateAll(inst.id);
          updated.push(...r.updated);
          failed.push(...r.failed);
        } else {
          for (const m of mr) {
            const r = await ipc.mrInstall(inst.id, m.id, m.update?.versionId, m.kind);
            if (r.failed.length > 0) failed.push(...r.failed);
            else updated.push(m.name);
          }
        }
        return { updated, failed };
      });
      setNote(
        t(`${out.updated.length} updated. A copy of the replaced files was saved.`, `${out.updated.length} actualizados. Se guardó una copia de lo reemplazado.`) +
          (out.failed.length > 0 ? ` ${t("Failed:", "Fallaron:")} ${out.failed.join(" · ")}` : ""),
      );
    } catch (e) {
      if (!isCancelled(e)) setErr(toAppError(e).message);
    }
    setCfUpdates(await ipc.cfCheckModUpdates(inst.id).catch(() => []));
    await changed();
  };

  const removeOne = (source: ModRow["source"], id: string) =>
    source === "curseforge" ? ipc.cfRemoveMod(inst.id, Number(id)) : ipc.mrRemove(inst.id, id);

  const remove = async (row: ModRow) => {
    setBusyKey(row.key);
    setErr(null);
    setNote(null);
    try {
      await removeOne(row.source, row.id);
      setCfUpdates((u) => u.filter((x) => row.source !== "curseforge" || x.projectId !== Number(row.id)));
      notify(t(`${row.name} removed. You can restore it below.`, `${row.name} se quitó. Podés restaurarlo abajo.`));
      await changed();
      // Only an offer: failing to work it out is not an error of the removal.
      setOrphans(await ipc.modOrphans(inst.id).catch(() => []));
    } catch (e) {
      setErr(`${t(`Could not remove ${row.name}.`, `No se pudo quitar ${row.name}.`)} ${toAppError(e).message}`);
    } finally {
      setBusyKey(null);
    }
  };

  const removeOrphans = async () => {
    setBusyKey("orphans");
    setErr(null);
    try {
      for (const o of orphans) await removeOne(o.source, o.id);
      notify(t("Unused dependencies removed", "Se quitaron las dependencias sin uso"));
      setOrphans([]);
    } catch (e) {
      setErr(toAppError(e).message);
    } finally {
      await changed();
      setBusyKey(null);
    }
  };

  const restore = async (b: ModBackup) => {
    setBusyKey(b.id);
    setErr(null);
    setNote(null);
    try {
      await ipc.cfRestoreModBackup(inst.id, b.id);
      setCfUpdates([]);
      setOrphans([]);
      await changed();
      notify(t("Previous files restored", "Archivos anteriores restaurados"));
    } catch (e) {
      setErr(toAppError(e).message);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <Dialog
      wide
      title={t("Installed mods", "Mods instalados")}
      onClose={onClose}
      footer={<Button onClick={onClose}>{t("Close", "Cerrar")}</Button>}
    >
      <p className="dialog-text imod-sub">
        <b title={inst.name}>{inst.name}</b> &middot; {inst.mcVersion} &middot; {LOADER_LABEL[inst.loader]}
      </p>
      {running && (
        <div className="notice notice-warn" role="status">
          <AlertIcon width={16} height={16} />
          <p>{t("The game is running. Stop it before changing mods.", "El juego está abierto. Cerralo antes de cambiar mods.")}</p>
        </div>
      )}
      <section className="imod-updates" aria-label={t("Updates", "Actualizaciones")}>
        <div className="imod-actions">
          <Button disabled={checking || updating || running || data.status !== "ready"} onClick={() => void check()}>
            {checking ? t("Checking", "Buscando") : t("Check for updates", "Buscar actualizaciones")}
          </Button>
          {outdated.length > 0 && (
            <Button variant="primary" disabled={locked} onClick={() => void update(outdated)}>
              {t(`Update all (${outdated.length})`, `Actualizar todos (${outdated.length})`)}
            </Button>
          )}
        </div>
        {updating && <JobProgress title={title} />}
        {note && <p className="dialog-text" role="status">{note}</p>}
        {err && <p className="form-err dialog-err" role="alert">{err}</p>}
        <ModBackups backups={backups} disabled={locked} onRestore={(b) => void restore(b)} />
      </section>
      {orphans.length > 0 && (
        <div className="notice notice-warn" role="status">
          <div>
            <p>{t("Nothing needs these dependencies any more:", "Ya nada usa estas dependencias:")} {orphans.map((o) => o.name).join(", ")}</p>
            <div className="dl-controls">
              <Button variant="primary" disabled={locked} onClick={() => void removeOrphans()}>
                {busyKey === "orphans" ? t("Removing", "Quitando") : t("Remove them too", "Quitarlas también")}
              </Button>
              <Button onClick={() => setOrphans([])}>{t("Keep them", "Dejarlas")}</Button>
            </div>
          </div>
        </div>
      )}
      {data.status === "loading" && (
        <div className="imod-list" aria-busy="true" aria-label={t("Loading installed mods", "Cargando mods instalados")}>
          {[0, 1, 2, 3].map((n) => <div key={n} className="imod skel-row" />)}
        </div>
      )}
      {data.status === "error" && (
        <div className="notice notice-err" role="alert">
          <AlertIcon width={16} height={16} />
          <p>
            {data.message}{" "}
            <button type="button" className="link" onClick={() => { setData({ status: "loading" }); void load(); }}>{t("Retry", "Reintentar")}</button>
          </p>
        </div>
      )}
      {data.status === "ready" && rows.length === 0 && (
        <p className="imod-empty">{t("No mods installed yet. Browse the Mods tab to add some.", "Todavía no hay mods instalados. Agregalos desde la pestaña Mods.")}</p>
      )}
      <ModList rows={rows} locked={locked} removing={busyKey} onUpdate={(r) => void update([r])} onRemove={(r) => void remove(r)} />
    </Dialog>
  );
}
