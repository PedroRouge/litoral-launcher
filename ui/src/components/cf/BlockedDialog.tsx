import { useState } from "react";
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

  const choose = async () => {
    setErr(null);
    let dir: string | null;
    try {
      dir = await ipc.pick("folder", "");
    } catch (e) {
      setErr(toAppError(e).message);
      return;
    }
    if (!dir) return;
    setBusy(true);
    try {
      const r = await ipc.cfImportManualFiles(instanceId, dir);
      setPending(instanceId, r.remaining);
      setLast({ imported: r.imported.length, remaining: r.remaining.length });
      void refreshInstances().catch(() => undefined);
      if (r.remaining.length === 0) notify(`${r.imported.length} ${r.imported.length === 1 ? "file" : "files"} imported`);
    } catch (e) {
      setErr(toAppError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const open = (url: string) => {
    ipc.openExternal(url).catch((e) => setErr(`Could not open the page. ${toAppError(e).message}`));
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
            <Button variant="primary" disabled={busy} onClick={() => void choose()}>
              <FolderIcon width={16} height={16} /> {busy ? tx(language, "Importing", "Importando") : tx(language, "Choose downloads folder", "Elegir carpeta de descargas")}
            </Button>
          )}
        </>
      }
    >
      <p className="dialog-text">
        {tx(language,
          `The authors of ${files.length === 1 ? "this file do" : "these files do"} not allow third-party launchers to download ${files.length === 1 ? "it" : "them"}. Download ${files.length === 1 ? "it" : "each one"} from CurseForge, then pick the folder where ${files.length === 1 ? "it" : "they"} landed${inst ? ` and it will be added to ${inst.name}` : ""}.`,
          `${files.length === 1 ? "El autor de este archivo no permite que launchers externos lo descarguen" : "Los autores de estos archivos no permiten que launchers externos los descarguen"}. Descargá ${files.length === 1 ? "el archivo" : "cada archivo"} desde CurseForge y elegí la carpeta donde quedó${inst ? ` para agregarlo a ${inst.name}` : ""}.`)}
      </p>

      {last && (
        <div className={`notice ${last.remaining === 0 ? "notice-ok" : "notice-warn"}`} role="status">
          <CheckIcon width={16} height={16} />
          <p>
            {tx(language, `Imported ${last.imported} ${last.imported === 1 ? "file" : "files"}${last.remaining > 0 ? `, ${last.remaining} still ${last.remaining === 1 ? "needs" : "need"} downloading.` : ". Everything is in place."}`, `Se importaron ${last.imported} archivos${last.remaining > 0 ? `; faltan descargar ${last.remaining}.` : ". Ya está todo listo."}`)}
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
              <Button aria-label={`Open ${f.name} on CurseForge`} onClick={() => open(f.websiteUrl)}>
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
