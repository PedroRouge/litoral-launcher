import { useCallback, useEffect, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { ipc, isCancelled, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { Instance, PackStatus, PackUpdateResult } from "../../lib/types";
import { Button } from "../glass/Glass";
import { JobProgress } from "./JobProgress";
import { useInlineConfirm } from "../../lib/inlineConfirm";

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; pack: PackStatus | null };

/** Version of the installed modpack and the in-place update. */
export function PackPanel({ inst }: { inst: Instance }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { gameBusy, runInstall, addPending, job, queued } = useLauncher();
  const [data, setData] = useState<Load>({ status: "loading" });
  const [confirm, setConfirm] = useState(false);
  useInlineConfirm(confirm, () => setConfirm(false));
  const [result, setResult] = useState<PackUpdateResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const title = t(`Modpack: ${inst.name}`, `Modpack: ${inst.name}`);
  const updating = job?.title === title || queued.some((q) => q.title === title);
  const playing = gameBusy(inst.id);

  const load = useCallback(async () => {
    setData({ status: "loading" });
    try {
      setData({ status: "ready", pack: await ipc.packStatus(inst.id) });
    } catch (e) {
      setData({ status: "error", message: toAppError(e).message });
    }
  }, [inst.id]);
  useEffect(() => { void load(); }, [load]);

  const update = async (versionId: string) => {
    setConfirm(false);
    setErr(null);
    setResult(null);
    try {
      const r = await runInstall(title, false, inst.id, () => ipc.packUpdate(inst.id, versionId));
      addPending(inst.id, r.blockedFiles);
      setResult(r);
      await load();
    } catch (e) {
      if (!isCancelled(e)) setErr(toAppError(e).message);
    }
  };

  if (updating) return <JobProgress title={title} />;
  if (data.status === "loading") return <p className="muted" role="status">{t("Looking for a newer version", "Buscando una versión nueva")}</p>;
  if (data.status === "error") {
    return (
      <p className="form-err" role="alert">
        {data.message} <button type="button" className="link" onClick={() => void load()}>{t("Retry", "Reintentar")}</button>
      </p>
    );
  }
  const pack = data.pack;
  if (!pack) return <p className="muted">{t("This instance was not installed from a modpack.", "Esta instancia no se instaló desde un modpack.")}</p>;
  const next = pack.available;

  return (
    <>
      <p className="muted">{t(`Installed: ${pack.name} ${pack.version}.`, `Instalado: ${pack.name} ${pack.version}.`)}</p>
      {!pack.updatable && <p className="muted">{t("This pack cannot be updated in place. To get a newer version, install it as a new instance.", "Este modpack no se puede actualizar en el lugar. Para una versión nueva, instalalo como una instancia nueva.")}</p>}
      {pack.updatable && !next && <p className="muted" role="status">{t("It is up to date.", "Está al día.")}</p>}
      {next && !confirm && (
        <div className="bk-row">
          <span className="bk-main"><b>{next.name}</b><small>{t("New version available", "Versión nueva disponible")}</small></span>
          <Button variant="primary" disabled={playing} onClick={() => setConfirm(true)}>{t("Update…", "Actualizar…")}</Button>
        </div>
      )}
      {next && confirm && (
        <div className="notice notice-warn">
          <div>
            <p>{t("Your worlds, options, server list and the settings you edited are kept. The pack's mods are replaced, and a copy of your worlds and mods is saved first.", "Se conservan tus mundos, opciones, lista de servidores y los ajustes que hayas editado. Los mods del modpack se reemplazan, y antes se guarda una copia de tus mundos y mods.")}</p>
            <div className="dl-controls">
              <Button variant="primary" disabled={playing} onClick={() => void update(next.versionId)}>{t("Update now", "Actualizar ahora")}</Button>
              <Button onClick={() => setConfirm(false)}>{t("Cancel", "Cancelar")}</Button>
            </div>
          </div>
        </div>
      )}
      {playing && <p className="field-hint field-hint-err" role="alert">{t("Close the game to update.", "Cerrá el juego para actualizar.")}</p>}
      {result && (
        <div role="status">
          <p className="tools-note">{t(`Updated to ${result.version}: ${result.added} files added, ${result.updated} updated, ${result.removed} removed.`, `Actualizado a ${result.version}: ${result.added} archivos nuevos, ${result.updated} actualizados, ${result.removed} quitados.`)}</p>
          {result.kept.length > 0 && (
            <details className="imod-backups">
              <summary>{t(`Kept as you had them (${result.kept.length})`, `Se dejaron como los tenías (${result.kept.length})`)}</summary>
              <ul className="bk-list">{result.kept.map((f) => <li key={f} className="muted">{f}</li>)}</ul>
            </details>
          )}
        </div>
      )}
      {err && <p className="form-err" role="alert">{err}</p>}
    </>
  );
}
