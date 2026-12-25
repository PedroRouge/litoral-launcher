import { useCallback, useEffect, useRef, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { LOADER_LABEL, formatBytes, formatDecimal } from "../../lib/format";
import { ipc, isCancelled, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { Language } from "../../lib/language";
import type { ImportCandidate, ImportPreview, ImportProblem, ImportResult, ImportScan, ImportSource } from "../../lib/types";
import { JobProgress } from "../cf/JobProgress";
import { Button, Dialog, Field } from "../glass/Glass";
import { CheckIcon, FolderIcon } from "../glass/Icons";

const SOURCE: Record<ImportSource, string> = { prism: "Prism Launcher", multimc: "MultiMC", curseforge: "CurseForge", modrinth: "Modrinth App" };

const PROBLEM: Record<ImportProblem, [string, string]> = {
  no_version: ["Its Minecraft version could not be read", "No se pudo leer su versión de Minecraft"],
  unsupported_loader: ["Uses a mod loader this launcher does not support", "Usa un cargador de mods que este launcher no admite"],
  invalid_metadata: ["Its settings file is damaged", "Su archivo de configuración está dañado"],
};

/** Gigabytes from 1 GB up, so a modpack never reads as "3276,8 MB". */
const size = (bytes: number, language: Language) =>
  bytes >= 1_073_741_824 ? `${formatDecimal(bytes / 1_073_741_824, language)} GB` : formatBytes(bytes, language);

const describe = (c: ImportCandidate) =>
  [SOURCE[c.source], c.mcVersion && `Minecraft ${c.mcVersion}`, c.mcVersion && LOADER_LABEL[c.loader]].filter(Boolean).join(", ");

type Step =
  | { at: "scanning" }
  | { at: "list"; scan: ImportScan }
  | { at: "scanFailed"; message: string }
  | { at: "preview"; scan: ImportScan; c: ImportCandidate; preview: ImportPreview | null; error: string | null }
  | { at: "importing" }
  | { at: "done"; result: ImportResult };

export function ImportInstancesDialog({ onClose }: { onClose: () => void }) {
  const { runInstall, select, setView, notify } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [step, setStep] = useState<Step>({ at: "scanning" });
  const [folder, setFolder] = useState<string | undefined>(undefined);
  const [name, setName] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState(false);
  /** Only the answer to the latest request is shown. */
  const turn = useRef(0);
  const open_ = useRef(true);
  useEffect(() => { open_.current = true; return () => { open_.current = false; }; }, []);

  const scan = useCallback((from?: string) => {
    const mine = ++turn.current;
    setFolder(from);
    setStep({ at: "scanning" });
    setFailure(null);
    ipc.importScan(from).then(
      (s) => mine === turn.current && setStep({ at: "list", scan: s }),
      (e) => mine === turn.current && setStep({ at: "scanFailed", message: toAppError(e).message }),
    );
  }, []);
  useEffect(() => scan(), [scan]);

  const choose = async () => {
    try {
      const path = await ipc.pick("folder", folder ?? "");
      if (path) scan(path);
    } catch (e) {
      setFailure(toAppError(e).message);
    }
  };

  const open = (from: ImportScan, c: ImportCandidate) => {
    const mine = ++turn.current;
    setName(c.name);
    setFailure(null);
    setStep({ at: "preview", scan: from, c, preview: null, error: null });
    ipc.importPreview(c.origin, c.path).then(
      (preview) => mine === turn.current && setStep({ at: "preview", scan: from, c, preview, error: null }),
      (e) => mine === turn.current && setStep({ at: "preview", scan: from, c, preview: null, error: toAppError(e).message }),
    );
  };

  const title = name.trim() || (step.at === "preview" ? step.c.name : "");
  const [job, setJob] = useState("");

  const run = async (current: Extract<Step, { at: "preview" }>) => {
    const { c } = current;
    setJob(title);
    setFailure(null);
    setCancelled(false);
    setStep({ at: "importing" });
    try {
      const result = await runInstall(title, true, null, () => ipc.importRun(c.origin, c.path, name.trim() || undefined), true, "import");
      setStep({ at: "done", result });
    } catch (e) {
      if (isCancelled(e)) {
        if (open_.current) setCancelled(true);
        else notify(tx(language, `Import of ${title} cancelled.`, `Importación de ${title} cancelada.`));
      } else {
        const message = toAppError(e).message;
        // The error shows in the dialog; only a closed dialog needs a toast.
        if (open_.current) setFailure(message);
        else notify(tx(language, `Could not import ${title}: ${message}`, `No se pudo importar ${title}: ${message}`), "err");
      }
      if (open_.current) setStep(current);
    }
  };

  const back = () => {
    turn.current++;
    setFailure(null);
    if (step.at === "preview") setStep({ at: "list", scan: step.scan });
  };

  return (
    <Dialog
      wide
      title={t("Import from another launcher", "Importar desde otro launcher")}
      onClose={onClose}
      footer={
        <>
          {step.at === "preview" && <Button className="foot-start" onClick={back}>{t("Back", "Volver")}</Button>}
          <Button onClick={onClose}>{step.at === "importing" ? t("Continue in background", "Seguir en segundo plano") : step.at === "done" ? t("Close", "Cerrar") : t("Cancel", "Cancelar")}</Button>
          {step.at === "preview" && (
            <Button variant="primary" disabled={!step.preview || !step.preview.enoughSpace} onClick={() => void run(step)}>
              {failure ? t("Try again", "Reintentar") : t("Import instance", "Importar instancia")}
            </Button>
          )}
          {step.at === "done" && (
            <Button variant="primary" onClick={() => { select(step.result.instance.id); setView("play"); onClose(); }}>{t("Go to instance", "Ir a la instancia")}</Button>
          )}
        </>
      }
    >
      {step.at === "scanning" && (
        <div role="status">
          <p className="dialog-text">{folder ? t("Looking in that folder…", "Buscando en esa carpeta…") : t("Looking for Prism, MultiMC, CurseForge and Modrinth on this PC…", "Buscando Prism, MultiMC, CurseForge y Modrinth en esta PC…")}</p>
          <div className="skeleton-rows" aria-hidden="true"><i /><i /><i /></div>
        </div>
      )}

      {step.at === "scanFailed" && (
        <div className="stack">
          <p className="notice notice-err" role="alert">{step.message}</p>
          <div className="inline-actions">
            <Button onClick={() => scan(folder)}>{t("Try again", "Reintentar")}</Button>
            <Button onClick={() => void choose()}><FolderIcon width={16} height={16} /> {t("Choose a folder", "Elegir una carpeta")}</Button>
          </div>
        </div>
      )}

      {step.at === "list" && (
        <div className="stack">
          {step.scan.warnings.length > 0 && (
            <div className="notice notice-warn" role="status">
              <div>
                {t("Some data could not be read, so instances may be missing.", "No se pudieron leer algunos datos; puede que falten instancias.")}
                <ul className="plain-list">{step.scan.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
              </div>
            </div>
          )}
          {step.scan.candidates.length === 0 ? (
            <div className="void">
              <h3>{t("No instances found", "No se encontraron instancias")}</h3>
              <p>{t("If your other launcher lives in another place (a portable Prism or MultiMC, another disk), choose its folder.", "Si tu otro launcher está en otro lugar (un Prism o MultiMC portátil, otro disco), elegí su carpeta.")}</p>
            </div>
          ) : (
            <ul className="rows" aria-label={t("Instances found", "Instancias encontradas")}>
              {step.scan.candidates.map((c) => (
                <li key={`${c.origin}|${c.path}`}>
                  <button type="button" className="row-pick" aria-disabled={c.problem ? true : undefined} onClick={() => !c.problem && open(step.scan, c)}>
                    <strong>{c.name}</strong>
                    <span>{describe(c)}</span>
                    {c.problem ? <em>{t(...PROBLEM[c.problem])}</em> : <small title={c.path}>{c.path}</small>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="inline-actions">
            <Button onClick={() => void choose()}><FolderIcon width={16} height={16} /> {t("Choose a folder", "Elegir una carpeta")}</Button>
            {folder !== undefined && <Button variant="ghost" onClick={() => scan()}>{t("Search this PC again", "Volver a buscar en esta PC")}</Button>}
          </div>
          <p className="field-hint">{t("Importing copies the instance. The original stays as it is.", "Importar copia la instancia. La original queda como está.")}</p>
          {failure && <p className="form-err" role="alert">{failure}</p>}
        </div>
      )}

      {step.at === "preview" && (
        <div className="form">
          <div className="lead">
            <strong>{step.c.name}</strong>
            <span>{describe(step.c)}</span>
          </div>
          {!step.preview && !step.error && <p className="field-hint" role="status">{t("Measuring what has to be copied…", "Calculando cuánto hay que copiar…")}</p>}
          {step.error && <p className="notice notice-err" role="alert">{step.error}</p>}
          {step.preview && (
            <>
              <dl className="facts">
                <div className="facts-big"><dt>{t("To copy", "A copiar")}</dt><dd>{size(step.preview.bytes, language)}</dd></div>
                <div><dt>{t("Free on disk", "Libre en disco")}</dt><dd>{step.preview.freeBytes === null ? t("Unknown", "No se sabe") : size(step.preview.freeBytes, language)}</dd></div>
                <div><dt>{t("Files", "Archivos")}</dt><dd>{step.preview.files.toLocaleString(language === "es" ? "es-AR" : "en-US")}</dd></div>
                <div><dt>{t("Worlds", "Mundos")}</dt><dd>{step.preview.worlds}</dd></div>
                <div><dt>Mods</dt><dd>{step.preview.mods}</dd></div>
              </dl>
              {!step.preview.enoughSpace && (
                <p className="notice notice-err" role="alert">{t("There is not enough disk space for this copy. Free some space and open it again.", "No hay espacio suficiente para esta copia. Liberá lugar y abrila de nuevo.")}</p>
              )}
              {step.preview.skipped.length > 0 && (
                <details className="more">
                  <summary>{t(`Links that will not be copied: ${step.preview.skipped.length}`, `Accesos directos que no se copian: ${step.preview.skipped.length}`)}</summary>
                  <ul className="plain-list">{step.preview.skipped.map((s) => <li key={s}>{s}</li>)}</ul>
                </details>
              )}
              <Field label={t("Name of the copy", "Nombre de la copia")}>
                <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={32} autoComplete="off" aria-label={t("Name of the copy", "Nombre de la copia")} placeholder={step.c.name} />
              </Field>
              <p className="field-hint">{t("Close the other launcher and the game before importing.", "Cerrá el otro launcher y el juego antes de importar.")}</p>
            </>
          )}
          {failure && <p className="notice notice-err" role="alert">{failure}</p>}
          {cancelled && !failure && <p className="notice notice-warn" role="status">{t("Import cancelled. Nothing was added to your instances.", "Importación cancelada. No se agregó nada a tus instancias.")}</p>}
        </div>
      )}

      {step.at === "importing" && <JobProgress title={job} what="import" />}

      {step.at === "done" && (
        <div className="stack">
          <div className="notice notice-ok" role="status">
            <CheckIcon width={16} height={16} />
            <p>{t(`${step.result.instance.name} is ready: ${step.result.files} files copied (${size(step.result.bytes, language)}).`, `${step.result.instance.name} está lista: se copiaron ${step.result.files} archivos (${size(step.result.bytes, language)}).`)}</p>
          </div>
          {step.result.skipped.length > 0 && (
            <details className="more">
              <summary>{t(`Not copied: ${step.result.skipped.length}`, `No se copiaron: ${step.result.skipped.length}`)}</summary>
              <ul className="plain-list">{step.result.skipped.map((s) => <li key={s}>{s}</li>)}</ul>
            </details>
          )}
        </div>
      )}
    </Dialog>
  );
}
