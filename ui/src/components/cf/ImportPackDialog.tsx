import { useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { tx, useLanguage } from "../../lib/language";
import { ipc, isCancelled, toAppError } from "../../lib/ipc";
import type { ModpackInstallResult } from "../../lib/types";
import { Button, Dialog, Field } from "../glass/Glass";
import { CheckIcon, ImportIcon } from "../glass/Icons";
import { JobProgress } from "./JobProgress";
import { Problems } from "./PackResult";

/** Imports a Modrinth .mrpack or a Litoral .litoralpack into a new instance (no API key needed). */
export function ImportPackDialog({
  path, onClose, onBlocked,
}: { path: string; onClose: () => void; onBlocked: (instanceId: string) => void }) {
  const { job, runInstall, addPending, refreshInstances, select, setView } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const file = path.split(/[\\/]/).pop() ?? path;
  const [name, setName] = useState("");
  const [phase, setPhase] = useState<"form" | "installing" | "done">("form");
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<ModpackInstallResult | null>(null);

  const jobTitle = name.trim() || file.replace(/\.(mrpack|litoralpack)$/i, "");

  const run = async () => {
    setErr(null);
    setPhase("installing");
    try {
      const r = await runInstall(jobTitle, true, null, () => ipc.importMrpack(path, name.trim() || undefined));
      addPending(r.instance.id, r.blockedFiles);
      await refreshInstances().catch(() => undefined);
      setResult(r);
      setPhase("done");
    } catch (e) {
      if (!isCancelled(e)) setErr(toAppError(e).message);
      setPhase("form");
    }
  };

  return (
    <Dialog
      title={t("Import file", "Importar archivo")}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{phase === "installing" ? t("Continue in background", "Seguir en segundo plano") : phase === "done" ? t("Close", "Cerrar") : t("Cancel", "Cancelar")}</Button>
          {phase === "done" && result && result.blockedFiles.length > 0 && (
            <Button onClick={() => onBlocked(result.instance.id)}>{t("Manual downloads", "Descargas manuales")} ({result.blockedFiles.length})</Button>
          )}
          {phase === "done" && result ? (
            <Button variant="primary" onClick={() => { select(result.instance.id); setView("play"); onClose(); }}>{t("Go to instance", "Ir a la instancia")}</Button>
          ) : (
            <Button variant="primary" disabled={phase === "installing"} onClick={() => void run()}>
              <ImportIcon width={16} height={16} /> {phase === "installing" ? t("Importing", "Importando") : err ? t("Try again", "Reintentar") : t("Import", "Importar")}
            </Button>
          )}
        </>
      }
    >
      {phase !== "done" && (
        <div className="form">
          <Field label={t("File", "Archivo")}>
            <code className="pd-file" title={path}>{file}</code>
          </Field>
          <Field label={t("Instance name", "Nombre de la instancia")} hint={t("Leave empty to use the pack name.", "Dejalo vacío para usar el nombre del modpack.")}>
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={file.replace(/\.(mrpack|litoralpack)$/i, "")}
              aria-label={t("Instance name", "Nombre de la instancia")}
              maxLength={32}
              autoComplete="off"
              disabled={phase === "installing"}
            />
          </Field>
          {job && phase === "form" && <p className="field-hint" role="status">{t(`It will start after ${job.title} finishes.`, `Va a empezar cuando termine ${job.title}.`)}</p>}
          {err && <p className="form-err" role="alert">{err}</p>}
        </div>
      )}
      {phase === "installing" && <JobProgress title={jobTitle} steps />}
      {phase === "done" && result && (
        <div className="pd-result">
          <div className="notice notice-ok" role="status">
            <CheckIcon width={16} height={16} />
            <p>{t(`${result.packName} ${result.packVersion} is ready as ${result.instance.name}: ${result.installed} of ${result.total} files installed.`, `${result.packName} ${result.packVersion} está listo como ${result.instance.name}: ${result.installed} de ${result.total} archivos instalados.`)}</p>
          </div>
          {result.droppedJvmArgs && result.droppedJvmArgs.length > 0 && (
            <p className="field-hint" role="status">
              {t(
                `${result.droppedJvmArgs.length} JVM flags were removed from the pack: ${result.droppedJvmArgs.slice(0, 3).join(" ")}${result.droppedJvmArgs.length > 3 ? " …" : ""}`,
                `Se quitaron ${result.droppedJvmArgs.length} flags JVM del pack: ${result.droppedJvmArgs.slice(0, 3).join(" ")}${result.droppedJvmArgs.length > 3 ? " …" : ""}`,
              )}
            </p>
          )}
          <Problems failed={result.failedFiles} blocked={result.blockedFiles} />
        </div>
      )}
    </Dialog>
  );
}
