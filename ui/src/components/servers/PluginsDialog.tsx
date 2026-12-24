import { useCallback, useEffect, useState } from "react";
import { formatBytes } from "../../lib/format";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { ServerInfo, ServerPlugin } from "../../lib/types";
import { Button, Dialog, Toggle } from "../glass/Glass";

export function PluginsDialog({ s, onClose }: { s: ServerInfo; onClose: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [list, setList] = useState<ServerPlugin[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const locked = s.status !== "stopped";

  const load = useCallback(async () => {
    try {
      setList(await ipc.serverPluginsList(s.id));
    } catch (e) {
      setError(toAppError(e).message);
    }
  }, [s.id]);
  useEffect(() => { void load(); }, [load]);

  const run = async (f: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNote("");
    try {
      setNote(await f());
    } catch (e) {
      setError(toAppError(e).message);
    } finally {
      await load();
      setBusy(false);
    }
  };

  const add = () => run(async () => {
    const p = await ipc.serverPluginAdd(s.id);
    if (!p) return "";
    return t(`${p.name} added. It loads on the next start.`, `Se agregó ${p.name}. Se carga en el próximo inicio.`);
  });

  return (
    <Dialog
      wide
      title={t(`Plugins of ${s.name}`, `Plugins de ${s.name}`)}
      onClose={() => (removing ? setRemoving(null) : onClose())}
      footer={
        <>
          <Button className="foot-start" onClick={() => void ipc.serverPluginsOpen(s.id).catch((e) => setError(toAppError(e).message))}>{t("Open folder", "Abrir carpeta")}</Button>
          <Button onClick={onClose}>{t("Close", "Cerrar")}</Button>
          <Button variant="primary" disabled={locked || busy} onClick={() => void add()}>{t("Add plugin", "Agregar plugin")}</Button>
        </>
      }
    >
      <div className="stack">
        <p className="notice notice-warn">{t("A plugin is code that runs on your PC with your permissions. Only add plugins from sources you trust.", "Un plugin es código que se ejecuta en tu PC con tus permisos. Agregá solo plugins de fuentes en las que confíes.")}</p>
        {locked && <p className="notice notice-warn" role="status">{t("Stop the server to add, turn off or remove plugins.", "Detené el servidor para agregar, apagar o quitar plugins.")}</p>}
        {list === null && !error && <div role="status"><span className="sr-only">{t("Loading plugins", "Cargando plugins")}</span><div className="skeleton-rows" aria-hidden="true"><i /><i /></div></div>}
        {list?.length === 0 && (
          <div className="void">
            <h3>{t("No plugins yet", "Todavía no hay plugins")}</h3>
            <p>{t("Download a plugin made for Paper, Spigot or Bukkit (a .jar) and add it here.", "Bajá un plugin hecho para Paper, Spigot o Bukkit (un .jar) y agregalo acá.")}</p>
          </div>
        )}
        {!!list?.length && (
          <ul className="rows">
            {list.map((p) => (
              <li key={p.file} className="row-item" data-off={!p.enabled || undefined}>
                <span className="row-main">
                  <strong>{p.name}</strong>
                  <small>{[p.version, p.file, formatBytes(p.size, language), p.enabled ? null : t("turned off", "apagado")].filter(Boolean).join(", ")}</small>
                </span>
                {removing === p.file ? (
                  <span className="row-end" role="group" aria-label={t(`Remove ${p.name}?`, `¿Quitar ${p.name}?`)}>
                    <Button autoFocus onClick={() => setRemoving(null)}>{t("Keep", "Conservar")}</Button>
                    <Button variant="danger" disabled={busy || locked} onClick={() => void run(async () => {
                      await ipc.serverPluginRemove(s.id, p.file);
                      setRemoving(null);
                      return t(`${p.name} removed.`, `Se quitó ${p.name}.`);
                    })}>{t("Delete file", "Borrar archivo")}</Button>
                  </span>
                ) : (
                  <span className="row-end">
                    <Toggle
                      checked={p.enabled}
                      disabled={locked || busy}
                      label={t(`Enable ${p.name}`, `Activar ${p.name}`)}
                      onChange={(enabled) => void run(async () => { await ipc.serverPluginSetEnabled(s.id, p.file, enabled); return ""; })}
                    />
                    <Button variant="ghost" disabled={locked || busy} aria-label={t(`Remove ${p.name}`, `Quitar ${p.name}`)} onClick={() => setRemoving(p.file)}>{t("Remove", "Quitar")}</Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        <p className="friends-note" role="status">{note}</p>
        {error && <p className="form-err" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}
