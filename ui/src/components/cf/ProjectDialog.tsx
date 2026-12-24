import { useEffect, useMemo, useRef, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { LOADER_LABEL, formatBytes, formatDownloads, formatDate } from "../../lib/format";
import { ipc, isCancelled, toAppError } from "../../lib/ipc";
import type { CfFile, CfKind, CfProject, Instance, ModInstallResult, ModpackInstallResult } from "../../lib/types";
import { Button, Dialog, Field } from "../glass/Glass";
import { AlertIcon, CheckIcon, DownloadIcon } from "../glass/Icons";
import { ExternalLink } from "./ExternalLink";
import { JobProgress } from "./JobProgress";
import { Problems } from "./PackResult";
import { ProjectLogo } from "./ProjectLogo";
import { useLanguage, tx } from "../../lib/language";
import { isJava } from "../../lib/rust";

type FilesState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; list: CfFile[] };

const RELEASE_LABEL = { release: "Release", beta: "Beta", alpha: "Alpha" } as const;

function pickDefault(list: CfFile[]): CfFile | undefined {
  return list.find((f) => f.releaseType === "release" && f.downloadable) ?? list.find((f) => f.downloadable) ?? list[0];
}

export function ProjectDialog({
  project, kind, mcVersion, onClose, onBlocked,
}: {
  project: CfProject;
  kind: CfKind;
  /** Minecraft version filter chosen in the catalog (modpacks only; mods follow the target instance). */
  mcVersion?: string;
  onClose: () => void;
  onBlocked: (instanceId: string) => void;
}) {
  const { instances: all, selected, select, setView, gameBusy, job, queued, runInstall, addPending, refreshInstances } = useLauncher();
  // Rust instances take no mods.
  const instances = all.filter(isJava);
  const { language } = useLanguage();
  // Mods, resource packs and shaders install into an instance; only mods need a loader.
  const isMod = kind !== "modpacks";
  const usesLoader = kind === "mods";
  const [targetId, setTargetId] = useState<string>((selected && isJava(selected) ? selected.id : instances[0]?.id) ?? "");
  const target: Instance | undefined = instances.find((i) => i.id === targetId);
  const vanilla = usesLoader && target?.loader === "vanilla";
  const [files, setFiles] = useState<FilesState>({ status: "idle" });
  const [attempt, setAttempt] = useState(0);
  const [fileId, setFileId] = useState<number | null>(null);
  const [packName, setPackName] = useState("");
  const [phase, setPhase] = useState<"form" | "installing" | "done">("form");
  const [err, setErr] = useState<string | null>(null);
  const errRef = useRef<HTMLParagraphElement>(null);
  // The footer is sticky, so on short windows an error can land underneath it: bring it into view.
  useEffect(() => {
    if (err) errRef.current?.scrollIntoView({ block: "nearest" });
  }, [err]);
  const [modResult, setModResult] = useState<ModInstallResult | null>(null);
  const [packResult, setPackResult] = useState<ModpackInstallResult | null>(null);

  const filterVersion = isMod ? target?.mcVersion : mcVersion || undefined;
  const filterLoader = usesLoader && target && target.loader !== "vanilla" ? target.loader : undefined;

  useEffect(() => {
    if (isMod && (!target || vanilla)) {
      setFiles({ status: "idle" });
      return;
    }
    let alive = true;
    setFiles({ status: "loading" });
    ipc.cfListFiles(project.id, filterVersion, filterLoader).then(
      (list) => {
        if (!alive) return;
        setFiles({ status: "ready", list });
        setFileId(pickDefault(list)?.id ?? null);
      },
      (e) => alive && setFiles({ status: "error", message: toAppError(e).message }),
    );
    return () => {
      alive = false;
    };
    // target identity is covered by version/loader/vanilla
  }, [project.id, isMod, filterVersion, filterLoader, vanilla, !!target, attempt]);

  const list = files.status === "ready" ? files.list : [];
  const file = list.find((f) => f.id === fileId);
  const busyGame = isMod && !!target && gameBusy(target.id);
  const noFiles = files.status === "ready" && list.length === 0;
  const blockedByAuthor = project.allowModDistribution === false || (file ? !file.downloadable : false);
  const canInstall = phase === "form" && files.status === "ready" && !!file && !busyGame && !vanilla && (!isMod || !!target);

  const jobTitle = isMod ? (target ? `${project.name} (${target.name})` : project.name) : packName.trim() || project.name;
  const waiting = queued.some((q) => q.title === jobTitle);

  const run = async () => {
    if (!canInstall) return;
    setErr(null);
    setPhase("installing");
    try {
      if (isMod && target) {
        const r = await runInstall(jobTitle, false, target.id, () => ipc.cfInstallMod(target.id, project.id, file?.id));
        addPending(target.id, r.blockedFiles);
        await refreshInstances().catch(() => undefined);
        setModResult(r);
      } else {
        const r = await runInstall(jobTitle, true, null, () => ipc.cfInstallModpack(project.id, file?.id, packName.trim() || undefined));
        addPending(r.instance.id, r.blockedFiles);
        await refreshInstances().catch(() => undefined);
        setPackResult(r);
      }
      setPhase("done");
    } catch (e) {
      if (!isCancelled(e)) setErr(toAppError(e).message);
      setPhase("form");
    }
  };

  const goToInstance = (id: string) => {
    select(id);
    setView("play");
    onClose();
  };

  const blockedList = modResult?.blockedFiles ?? packResult?.blockedFiles ?? [];
  const blockedInstanceId = isMod ? target?.id : packResult?.instance.id;

  const footer = (
    <>
      <Button onClick={onClose}>{phase === "installing" ? tx(language, "Continue in background", "Seguir en segundo plano") : phase === "done" ? tx(language, "Close", "Cerrar") : tx(language, "Cancel", "Cancelar")}</Button>
      {phase === "done" && blockedList.length > 0 && blockedInstanceId && (
        <Button variant={packResult ? "glass" : "primary"} onClick={() => onBlocked(blockedInstanceId)}>
          {tx(language, "Manual downloads", "Descargas manuales")} ({blockedList.length})
        </Button>
      )}
      {phase === "done" && packResult && (
        <Button variant="primary" onClick={() => goToInstance(packResult.instance.id)}>{tx(language, "Go to instance", "Ir a la instancia")}</Button>
      )}
      {phase !== "done" && (
        <Button variant="primary" disabled={!canInstall} onClick={() => void run()}>
          <DownloadIcon width={16} height={16} />
          {phase === "installing" ? waiting ? tx(language, "Queued", "En cola") : tx(language, "Installing", "Instalando") : err ? tx(language, "Try again", "Reintentar") : isMod ? tx(language, "Install", "Instalar") : tx(language, "Install as new instance", "Instalar como nueva instancia")}
        </Button>
      )}
    </>
  );

  const fileOptions = useMemo(
    () =>
      list.map((f) => (
        <option key={f.id} value={f.id}>
          {RELEASE_LABEL[f.releaseType]} · {f.displayName}
          {f.downloadable ? "" : " (manual download)"}
        </option>
      )),
    [list],
  );

  return (
    <Dialog wide title={project.name} onClose={onClose} footer={footer}>
      <div className="pd-head">
        <ProjectLogo url={project.logoUrl} name={project.name} size={56} />
        <div className="pd-head-text">
          <span className="pd-by">{tx(language, "by", "de")} {project.author}</span>
          <span className="pd-stats">
            <DownloadIcon width={13} height={13} /> {formatDownloads(project.downloadCount, language)}
          </span>
          <ExternalLink href={project.websiteUrl}>{tx(language, "View on CurseForge", "Ver en CurseForge")}</ExternalLink>
        </div>
      </div>
      <p className="pd-summary">{project.summary}</p>
      {project.categories.length > 0 && (
        <ul className="tags" aria-label={tx(language, "Categories", "Categorías")}>
          {project.categories.map((c) => <li key={c}>{c}</li>)}
        </ul>
      )}

      {phase !== "done" && (
        <div className="form pd-form">
          {isMod ? (
            <Field label={tx(language, "Install into", "Instalar en")}>
              {instances.length === 0 ? (
                <p className="field-hint field-hint-err" role="alert">{tx(language, "Create an instance first, then come back to install this mod.", "Primero creá una instancia y después volvé para instalar este mod.")}</p>
              ) : (
                <select
                  className="input"
                  value={targetId}
                  aria-label={tx(language, "Target instance", "Instancia de destino")}
                  disabled={phase === "installing"}
                  onChange={(e) => setTargetId(e.target.value)}
                >
                  {instances.map((i) => (
                    <option key={i.id} value={i.id}>{i.name} · {i.mcVersion} · {LOADER_LABEL[i.loader]}</option>
                  ))}
                </select>
              )}
            </Field>
          ) : (
            <Field label={tx(language, "Instance name", "Nombre de la instancia")} hint={tx(language, "Leave empty to use the pack name.", "Dejalo vacío para usar el nombre del modpack.")}>
              <input
                className="input"
                value={packName}
                onChange={(e) => setPackName(e.target.value)}
                placeholder={project.name}
                aria-label={tx(language, "Instance name", "Nombre de la instancia")}
                maxLength={32}
                autoComplete="off"
                disabled={phase === "installing"}
              />
            </Field>
          )}

          {vanilla && (
            <div className="notice notice-warn" role="alert">
              <AlertIcon width={16} height={16} />
              <p>
                {target?.name} {tx(language, "is Vanilla, so it has no mod loader. Edit it in Instances and choose Fabric, Quilt, Forge or NeoForge to install mods.", "es Vanilla y no tiene cargador de mods. Editala en Instancias y elegí Fabric, Quilt, Forge o NeoForge.")}
              </p>
            </div>
          )}
          {busyGame && (
            <div className="notice notice-warn" role="alert">
              <AlertIcon width={16} height={16} />
              <p>{tx(language, `The game for ${target?.name} is running. Stop it before changing its mods.`, `El juego de ${target?.name} está en ejecución. Cerralo antes de cambiar sus mods.`)}</p>
            </div>
          )}

          {!vanilla && (
            <Field label={isMod ? tx(language, "File", "Archivo") : tx(language, "Pack version", "Versión del modpack")}>
              {files.status === "loading" && (
                <select className="input" disabled aria-busy="true" aria-label={tx(language, "File", "Archivo")}><option>{tx(language, "Loading files", "Cargando archivos")}</option></select>
              )}
              {files.status === "error" && (
                <p className="field-hint field-hint-err" role="alert">
                  {files.message}{" "}
                  <button type="button" className="link" onClick={() => setAttempt((n) => n + 1)}>{tx(language, "Retry", "Reintentar")}</button>
                </p>
              )}
              {noFiles && (
                <p className="field-hint field-hint-err" role="alert">
                  {isMod && target
                    ? tx(language, `No file for Minecraft ${target.mcVersion} on ${LOADER_LABEL[target.loader]}. Pick another instance.`, `No hay archivos para Minecraft ${target.mcVersion} con ${LOADER_LABEL[target.loader]}. Elegí otra instancia.`)
                    : tx(language, "This project has no files for that Minecraft version.", "Este proyecto no tiene archivos para esa versión de Minecraft.")}
                </p>
              )}
              {files.status === "ready" && list.length > 0 && (
                <select
                  className="input"
                  value={fileId ?? ""}
                  aria-label={isMod ? tx(language, "File", "Archivo") : tx(language, "Pack version", "Versión del modpack")}
                  disabled={phase === "installing"}
                  onChange={(e) => setFileId(Number(e.target.value))}
                >
                  {fileOptions}
                </select>
              )}
            </Field>
          )}

          {file && !vanilla && (
            <dl className="fmeta">
              <div><dt>{tx(language, "Type", "Tipo")}</dt><dd><span className="tag-pill" data-kind={file.releaseType}>{RELEASE_LABEL[file.releaseType]}</span></dd></div>
              <div><dt>Minecraft</dt><dd title={file.gameVersions.join(", ")}>{file.gameVersions.slice(0, 4).join(", ")}{file.gameVersions.length > 4 ? ` +${file.gameVersions.length - 4}` : ""}</dd></div>
              <div><dt>{tx(language, "Size", "Tamaño")}</dt><dd>{formatBytes(file.fileLength, language)}</dd></div>
              <div><dt>{tx(language, "Date", "Fecha")}</dt><dd>{formatDate(file.date, language)}</dd></div>
            </dl>
          )}
          {file && !vanilla && blockedByAuthor && (
            <div className="notice notice-warn" role="status">
              <AlertIcon width={16} height={16} />
              <p>{tx(language, "The author blocks third-party downloads. After installing you will download this file yourself from CurseForge.", "El autor no permite descargas desde launchers externos. Después de instalar, vas a tener que descargar este archivo desde CurseForge.")}</p>
            </div>
          )}
          {job && phase === "form" && <p className="field-hint" role="status">{tx(language, `It will start after ${job.title} finishes.`, `Va a empezar cuando termine ${job.title}.`)}</p>}
          {err && <p ref={errRef} className="form-err" role="alert">{err}</p>}
        </div>
      )}

      {phase === "installing" && <JobProgress title={jobTitle} steps={!isMod} />}

      {phase === "done" && modResult && (
        <div className="pd-result">
          {modResult.installed.length > 0 ? (
            <div className="notice notice-ok" role="status">
              <CheckIcon width={16} height={16} />
              <div>
                <p>
                  {tx(language, `Installed ${modResult.installed.length} ${modResult.installed.length === 1 ? "mod" : "mods"} into ${target?.name}.`, `Se instalaron ${modResult.installed.length} mods en ${target?.name}.`)}
                </p>
                <ul className="plain-list">
                  {modResult.installed.map((m) => (
                    <li key={m.projectId}>
                      <b title={m.projectName}>{m.projectName}</b>
                      {m.autoDependency && <span className="tag-pill" data-kind="dep">{tx(language, "Dependency", "Dependencia")}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : modResult.blockedFiles.length === 0 && modResult.failedFiles.length === 0 ? (
            <div className="notice notice-ok" role="status">
              <CheckIcon width={16} height={16} />
              <p>{tx(language, `Nothing new to install. ${target?.name} already has this mod.`, `No hay nada nuevo para instalar. ${target?.name} ya tiene este mod.`)}</p>
            </div>
          ) : null}
          <Problems failed={modResult.failedFiles} blocked={modResult.blockedFiles} unresolved={modResult.unresolvedDependencies} />
        </div>
      )}

      {phase === "done" && packResult && (
        <div className="pd-result">
          <div className="notice notice-ok" role="status">
            <CheckIcon width={16} height={16} />
            <p>
              {tx(language, `${packResult.packName} ${packResult.packVersion} is ready as ${packResult.instance.name}: ${packResult.installed} of ${packResult.total} mods installed.`, `${packResult.packName} ${packResult.packVersion} está listo como ${packResult.instance.name}: ${packResult.installed} de ${packResult.total} mods instalados.`)}
            </p>
          </div>
          <Problems failed={packResult.failedFiles} blocked={packResult.blockedFiles} />
        </div>
      )}
    </Dialog>
  );
}
