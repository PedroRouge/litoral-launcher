import { useCallback, useEffect, useRef, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { ipc, toAppError } from "../../lib/ipc";
import { Button, Dialog } from "../glass/Glass";
import { CheckIcon, ExternalIcon, FolderIcon } from "../glass/Icons";
import { useLanguage, tx } from "../../lib/language";

/** "Manual download needed": files CurseForge authors keep off third-party launchers. */
export function BlockedDialog({ instanceId, onClose }: { instanceId: string; onClose: () => void }) {
  const { instances, pending, setPending, refreshInstances, notify } = useLauncher();
  const { language } = useLanguage();
  const inst = instances.find((i) => i.id === instanceId);
  const files = pending[instanceId] ?? [];
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [last, setLast] = useState<{ imported: number; remaining: number } | null>(null);

  const working = useRef(false);
  const count = useRef(files.length);
  count.current = files.length;

  /** `dir` empty = the Downloads folder. `quiet` leaves the screen as is when nothing was found. */
  const importFrom = useCallback(async (dir: string, quiet: boolean) => {
    if (working.current || count.current === 0) return;
    working.current = true;
    if (!quiet) {
      setBusy(true);
      setErr(null);
    }
    try {
      const r = await ipc.cfImportManualFiles(instanceId, dir);
      setPending(instanceId, r.remaining);
      if (!quiet || r.imported.length > 0) setLast({ imported: r.imported.length, remaining: r.remaining.length });
      if (r.imported.length > 0) void refreshInstances().catch(() => undefined);
      if (r.imported.length > 0 && r.remaining.length === 0) {
        notify(tx(language, `Files imported: ${r.imported.length}`, `Archivos importados: ${r.imported.length}`));
      }
    } catch (e) {
      if (!quiet) setErr(toAppError(e).message);
    } finally {
      working.current = false;
      if (!quiet) setBusy(false);
    }
  }, [instanceId, language, notify, refreshInstances, setPending]);

  // Picks the files up by itself when the player comes back from the browser.
  useEffect(() => {
    const check = () => void importFrom("", true);
    check();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [importFrom]);

  const choose = async () => {
    setErr(null);
    let dir: string | null;
    try {
      dir = await ipc.pick("folder", "");
    } catch (e) {
      setErr(toAppError(e).message);
      return;
    }
    if (dir) await importFrom(dir, false);
  };

  const open = (url: string) => {
    ipc.openExternal(url).catch((e) => setErr(tx(language, `Could not open the page. ${toAppError(e).message}`, `No se pudo abrir la página. ${toAppError(e).message}`)));
  };

  const title = tx(language, "Manual download needed", "Hace falta una descarga manual");
  return (
    <Dialog
      wide
      title={title}
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>{files.length === 0 ? tx(language, "Done", "Listo") : tx(language, "Later", "Más tarde")}</Button>
          {files.length > 0 && (
            <>
              <Button disabled={busy} onClick={() => void choose()}>
                <FolderIcon width={16} height={16} /> {tx(language, "Other folder", "Otra carpeta")}
              </Button>
              <Button variant="primary" disabled={busy} onClick={() => void importFrom("", false)}>
                {busy ? tx(language, "Importing", "Importando") : tx(language, "Check Downloads", "Revisar Descargas")}
              </Button>
            </>
          )}
        </>
      }
    >
      <p className="dialog-text">
        {tx(language,
          `The authors of ${files.length === 1 ? "this file do" : "these files do"} not allow third-party launchers to download ${files.length === 1 ? "it" : "them"}. Download ${files.length === 1 ? "it" : "each one"} from CurseForge: the launcher looks for ${files.length === 1 ? "it" : "them"} in your Downloads folder${inst ? ` and adds ${files.length === 1 ? "it" : "them"} to ${inst.name}` : ""}.`,
          `${files.length === 1 ? "El autor de este archivo no permite que launchers externos lo descarguen" : "Los autores de estos archivos no permiten que launchers externos los descarguen"}. Descargá ${files.length === 1 ? "el archivo" : "cada archivo"} desde CurseForge: el launcher lo busca en tu carpeta Descargas${inst ? ` y lo agrega a ${inst.name}` : ""}.`)}
      </p>

      {last && (
        <div className={`notice ${last.remaining === 0 ? "notice-ok" : "notice-warn"}`} role="status">
          <CheckIcon width={16} height={16} />
          <p>
            {tx(language, `Imported ${last.imported} ${last.imported === 1 ? "file" : "files"}${last.remaining > 0 ? `, ${last.remaining} still ${last.remaining === 1 ? "needs" : "need"} downloading.` : ". Everything is in place."}`, `${last.imported === 1 ? "Se importó 1 archivo" : `Se importaron ${last.imported} archivos`}${last.remaining > 0 ? `; faltan descargar ${last.remaining}.` : ". Ya está todo listo."}`)}
          </p>
        </div>
      )}

      {files.length > 0 && (
        <ul className="blist" aria-label={tx(language, "Files to download", "Archivos para descargar")}>
          {files.map((f) => (
            <li key={`${f.projectId}-${f.fileId}`} className="brow">
              <span className="brow-text">
                <strong title={f.name}>{f.name}</strong>
                <code title={f.fileName}>{f.fileName}</code>
              </span>
              <Button aria-label={tx(language, `Open ${f.name} on CurseForge`, `Abrir ${f.name} en CurseForge`)} onClick={() => open(f.websiteUrl)}>
                {tx(language, "Open page", "Abrir página")} <ExternalIcon width={14} height={14} />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {err && <p className="form-err dialog-err" role="alert">{err}</p>}
    </Dialog>
  );
}
