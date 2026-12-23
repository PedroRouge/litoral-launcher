import { useEffect, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { LOADER_LABEL } from "../../lib/format";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { CfKind, Instance, InstalledMod, ModBackup, ModUpdate, MrInstalledMod } from "../../lib/types";
import { InstallBar } from "./InstallBar";
import { Button, Dialog } from "../glass/Glass";
import { AlertIcon, TrashIcon } from "../glass/Icons";

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; list: InstalledMod[] };

export function InstalledModsDialog({ inst, onClose }: { inst: Instance; onClose: () => void }) {
  const { gameBusy, refreshInstances, notify, install, resetInstall, job } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [updates, setUpdates] = useState<ModUpdate[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [updErr, setUpdErr] = useState<string | null>(null);
  const [updNote, setUpdNote] = useState<string | null>(null);
  const [backups, setBackups] = useState<ModBackup[]>([]);
  const [state, setState] = useState<State>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [confirm, setConfirm] = useState<number | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const [rowErr, setRowErr] = useState<string | null>(null);
  const running = gameBusy(inst.id);
  const [mr, setMr] = useState<MrInstalledMod[]>([]);
  const [mrBusy, setMrBusy] = useState<string | null>(null);
  const [mrErr, setMrErr] = useState<string | null>(null);
  const loadMr = () => ipc.mrListInstalled(inst.id, true).then(setMr, () => undefined);
  useEffect(() => {
    void loadMr();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inst.id]);
  const mrKind = (folder: string): CfKind => (folder === "resourcepacks" ? "resourcepacks" : folder === "shaderpacks" ? "shaders" : "mods");
  const mrAct = async (m: MrInstalledMod, what: "update" | "remove") => {
    setMrBusy(m.projectId);
    setMrErr(null);
    try {
      if (what === "remove") await ipc.mrRemove(inst.id, m.projectId);
      else await ipc.mrInstall(inst.id, m.projectId, m.updateVersionId ?? undefined, mrKind(m.folder));
      await refreshInstances().catch(() => undefined);
      await loadMr();
    } catch (e) {
      setMrErr(toAppError(e).message);
    } finally {
      setMrBusy(null);
    }
  };

  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    ipc.cfListInstalledMods(inst.id).then(
      (list) => alive && setState({ status: "ready", list }),
      (e) => alive && setState({ status: "error", message: toAppError(e).message }),
    );
    return () => {
      alive = false;
    };
  }, [inst.id, attempt]);

  const loadBackups = () => ipc.cfListModBackups(inst.id).then(setBackups, () => undefined);
  useEffect(() => {
    void loadBackups();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inst.id]);

  const check = async () => {
    setChecking(true);
    setUpdErr(null);
    setUpdNote(null);
    try {
      const u = await ipc.cfCheckModUpdates(inst.id);
      setUpdates(u);
      if (u.length === 0) setUpdNote(t("Everything is up to date.", "Todo está al día."));
    } catch (e) {
      setUpdErr(toAppError(e).message);
    } finally {
      setChecking(false);
    }
  };

  const runUpdate = async (ids?: number[]) => {
    setUpdating(true);
    setUpdErr(null);
    setUpdNote(null);
    resetInstall();
    try {
      const r = await ipc.cfUpdateMods(inst.id, ids);
      const ok = r.outcomes.filter((o) => o.updated).length;
      const bad = r.outcomes.filter((o) => !o.updated);
      setUpdNote(
        t(`${ok} updated.`, `${ok} actualizados.`) +
          (bad.length ? " " + bad.map((o) => `${o.projectName}: ${o.reason ?? "?"}`).join(" · ") : "") +
          (r.backupId ? " " + t("A backup of the replaced files was saved.", "Se guardó una copia de lo reemplazado.") : ""),
      );
      const [list, u] = await Promise.all([ipc.cfListInstalledMods(inst.id), ipc.cfCheckModUpdates(inst.id)]);
      setState({ status: "ready", list });
      setUpdates(u);
      void loadBackups();
      void refreshInstances().catch(() => undefined);
    } catch (e) {
      setUpdErr(toAppError(e).message);
    } finally {
      setUpdating(false);
    }
  };

  const restore = async (b: ModBackup) => {
    setUpdating(true);
    setUpdErr(null);
    try {
      await ipc.cfRestoreModBackup(inst.id, b.id);
      setState({ status: "ready", list: await ipc.cfListInstalledMods(inst.id) });
      setUpdates(null);
      void loadBackups();
      notify(t("Previous versions restored", "Versiones anteriores restauradas"));
    } catch (e) {
      setUpdErr(toAppError(e).message);
    } finally {
      setUpdating(false);
    }
  };

  const remove = async (m: InstalledMod) => {
    setRemoving(m.projectId);
    setRowErr(null);
    try {
      await ipc.cfRemoveMod(inst.id, m.projectId);
      setState((s) => (s.status === "ready" ? { status: "ready", list: s.list.filter((x) => x.projectId !== m.projectId) } : s));
      setConfirm(null);
      void refreshInstances().catch(() => undefined);
      notify(t(`${m.projectName} removed`, `${m.projectName} se quitó`));
    } catch (e) {
      setRowErr(`${t(`Could not remove ${m.projectName}.`, `No se pudo quitar ${m.projectName}.`)} ${toAppError(e).message}`);
    } finally {
      setRemoving(null);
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
          <p>{t("The game is running. Stop it before removing mods.", "El juego está abierto. Cerralo antes de quitar mods.")}</p>
        </div>
      )}
      <section className="imod-updates" aria-label={t("Updates", "Actualizaciones")}>
        <div className="imod-actions">
          <Button disabled={checking || updating || running} onClick={() => void check()}>
            {checking ? t("Checking", "Buscando") : t("Check for updates", "Buscar actualizaciones")}
          </Button>
          {updates && updates.length > 0 && (
            <Button variant="primary" disabled={updating || running || !!job} onClick={() => void runUpdate()}>
              {t(`Update all (${updates.length})`, `Actualizar todos (${updates.length})`)}
            </Button>
          )}
        </div>
        {updating && install?.instanceId === inst.id && <InstallBar progress={install} idleLabel={t("Updating", "Actualizando")} />}
        {updErr && <p className="form-err dialog-err" role="alert">{updErr}</p>}
        {updNote && <p className="dialog-text" role="status">{updNote}</p>}
        {updates && updates.length > 0 && (
          <ul className="imod-list" aria-label={t("Available updates", "Actualizaciones disponibles")}>
            {updates.map((u) => (
              <li key={u.projectId} className="imod">
                <span className="imod-text">
                  <strong title={u.projectName}>{u.projectName}</strong>
                  <small title={`${u.currentFileName} → ${u.newFileName}`}>
                    {u.currentFileName} → {u.newFileName} · {u.newDate.slice(0, 10)}
                    {u.newReleaseType !== "release" ? ` · ${u.newReleaseType}` : ""}
                  </small>
                </span>
                <Button disabled={updating || running || !!job} onClick={() => void runUpdate([u.projectId])}>
                  {t("Update", "Actualizar")}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {backups.length > 0 && (
          <details className="imod-backups">
            <summary>{t(`Go back to a previous version (${backups.length})`, `Volver a una versión anterior (${backups.length})`)}</summary>
            <ul className="imod-list">
              {backups.map((b) => (
                <li key={b.id} className="imod">
                  <span className="imod-text">
                    <strong>{new Date(b.createdMs).toLocaleString(language === "es" ? "es-AR" : "en-US")}</strong>
                    <small>{b.mods.map((m) => m.projectName).join(", ")}</small>
                  </span>
                  <Button disabled={updating || running || !!job} onClick={() => void restore(b)}>
                    {t("Restore", "Restaurar")}
                  </Button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
      {state.status === "loading" && (
        <div className="imod-list" aria-busy="true" aria-label={t("Loading installed mods", "Cargando mods instalados")}>
          {[0, 1, 2, 3].map((n) => <div key={n} className="imod skel-row" />)}
        </div>
      )}
      {state.status === "error" && (
        <div className="notice notice-err" role="alert">
          <AlertIcon width={16} height={16} />
          <p>
            {state.message}{" "}
            <button type="button" className="link" onClick={() => setAttempt((n) => n + 1)}>{t("Retry", "Reintentar")}</button>
          </p>
        </div>
      )}
      {mr.length > 0 && (
        <>
          <h3 className="imod-h">Modrinth</h3>
          <ul className="imod-list" aria-label={t("Modrinth mods", "Mods de Modrinth")}>
            {mr.map((m) => (
              <li key={m.projectId} className="imod">
                <span className="imod-text">
                  <strong title={m.name}>{m.name}</strong>
                  <small title={m.fileName}>{m.fileName}</small>
                </span>
                {m.autoDependency && <span className="tag-pill" data-kind="dep">{t("Dependency", "Dependencia")}</span>}
                {m.updateVersionId && (
                  <Button variant="primary" disabled={running || !!job || mrBusy === m.projectId} onClick={() => void mrAct(m, "update")}>
                    {mrBusy === m.projectId ? t("Working", "Trabajando") : t(`Update to ${m.updateName ?? "latest"}`, `Actualizar a ${m.updateName ?? "la última"}`)}
                  </Button>
                )}
                <button type="button" className="icon-btn" aria-label={t(`Remove ${m.name}`, `Quitar ${m.name}`)} disabled={running || !!job || mrBusy === m.projectId} onClick={() => void mrAct(m, "remove")}>
                  <TrashIcon width={16} height={16} />
                </button>
              </li>
            ))}
          </ul>
          {mrErr && <p className="form-err" role="alert">{mrErr}</p>}
        </>
      )}
      {state.status === "ready" && state.list.length === 0 && mr.length === 0 && (
        <p className="imod-empty">{t("No mods installed yet. Browse the Mods tab to add some.", "Todavía no hay mods instalados. Agregalos desde la pestaña Mods.")}</p>
      )}
      {state.status === "ready" && state.list.length > 0 && (
        <ul className="imod-list" aria-label={t("Installed mods", "Mods instalados")}>
          {state.list.map((m) => (
            <li key={`${m.projectId}-${m.fileId}`} className="imod">
              {confirm === m.projectId ? (
                <>
                  <span className="imod-text">
                    <strong>{t(`Remove ${m.projectName}?`, `¿Quitar ${m.projectName}?`)}</strong>
                    <small>{t("Mods that depend on it may stop loading.", "Los mods que dependan de este pueden dejar de cargar.")}</small>
                  </span>
                  <span className="imod-actions">
                    <Button onClick={() => setConfirm(null)} disabled={removing === m.projectId}>{t("Cancel", "Cancelar")}</Button>
                    <Button variant="danger" disabled={removing === m.projectId || running || !!job} onClick={() => void remove(m)}>
                      {removing === m.projectId ? t("Removing", "Quitando") : t("Remove", "Quitar")}
                    </Button>
                  </span>
                </>
              ) : (
                <>
                  <span className="imod-text">
                    <strong title={m.projectName}>{m.projectName}</strong>
                    <small title={m.fileName}>{m.fileName}</small>
                  </span>
                  {m.autoDependency && <span className="tag-pill" data-kind="dep">{t("Dependency", "Dependencia")}</span>}
                  {m.folder !== "mods" && <span className="tag-pill" data-kind="dep">{m.folder}</span>}
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={t(`Remove ${m.projectName}`, `Quitar ${m.projectName}`)}
                    disabled={running}
                    onClick={() => { setRowErr(null); setConfirm(m.projectId); }}
                  >
                    <TrashIcon width={16} height={16} />
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {rowErr && <p className="form-err dialog-err" role="alert">{rowErr}</p>}
    </Dialog>
  );
}
