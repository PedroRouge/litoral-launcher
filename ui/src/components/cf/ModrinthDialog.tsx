import { useEffect, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { LOADER_LABEL, formatBytes, formatDownloads, formatDate } from "../../lib/format";
import { ipc, isCancelled, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { CfKind, ModpackInstallResult, MrInstallOut, MrProject, MrVersion } from "../../lib/types";
import { Button, Dialog, Field } from "../glass/Glass";
import { AlertIcon, CheckIcon, DownloadIcon } from "../glass/Icons";
import { ExternalLink } from "./ExternalLink";
import { JobProgress } from "./JobProgress";
import { ProjectLogo } from "./ProjectLogo";
import { isJava } from "../../lib/rust";

const REL = { release: "Release", beta: "Beta", alpha: "Alpha" } as const;

export function ModrinthDialog({ project, kind, mcVersion, onClose }: { project: MrProject; kind: CfKind; mcVersion?: string; onClose: () => void }) {
  const { instances: all, selected, select, setView, gameBusy, job, queued, runInstall, refreshInstances } = useLauncher();
  // Rust instances take no mods.
  const instances = all.filter(isJava);
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const isMod = kind !== "modpacks";
  const usesLoader = kind === "mods";
  const [targetId, setTargetId] = useState((selected && isJava(selected) ? selected.id : instances[0]?.id) ?? "");
  const target = instances.find((i) => i.id === targetId);
  const vanilla = usesLoader && target?.loader === "vanilla";
  const [versions, setVersions] = useState<MrVersion[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [versionId, setVersionId] = useState("");
  const [packName, setPackName] = useState("");
  const [phase, setPhase] = useState<"form" | "installing" | "done">("form");
  const [err, setErr] = useState<string | null>(null);
  const [modOut, setModOut] = useState<MrInstallOut | null>(null);
  const [packOut, setPackOut] = useState<ModpackInstallResult | null>(null);

  const fv = isMod ? target?.mcVersion : mcVersion || undefined;
  const fl = usesLoader && target && target.loader !== "vanilla" ? target.loader : undefined;

  useEffect(() => {
    if (isMod && (!target || vanilla)) {
      setVersions(null);
      return;
    }
    let alive = true;
    setVersions(null);
    setLoadErr(null);
    ipc.mrListVersions(project.id, fv, fl).then(
      (l) => {
        if (!alive) return;
        setVersions(l);
        setVersionId((l.find((v) => v.releaseType === "release") ?? l[0])?.id ?? "");
      },
      (e) => alive && setLoadErr(toAppError(e).message),
    );
    return () => {
      alive = false;
    };
  }, [project.id, isMod, fv, fl, vanilla, !!target, attempt]);

  const ver = versions?.find((v) => v.id === versionId);
  const busy = isMod && !!target && gameBusy(target.id);
  const canInstall = phase === "form" && !!ver && !busy && !vanilla && (!isMod || !!target);

  const jobTitle = isMod ? (target ? `${project.name} (${target.name})` : project.name) : packName.trim() || project.name;
  const waiting = queued.some((q) => q.title === jobTitle);

  const run = async () => {
    if (!canInstall) return;
    setErr(null);
    setPhase("installing");
    try {
      if (isMod && target) setModOut(await runInstall(jobTitle, false, target.id, () => ipc.mrInstall(target.id, project.id, versionId, kind)));
      else setPackOut(await runInstall(jobTitle, true, null, () => ipc.mrInstallModpack(project.id, versionId, packName.trim() || undefined)));
      await refreshInstances().catch(() => undefined);
      setPhase("done");
    } catch (e) {
      if (!isCancelled(e)) setErr(toAppError(e).message);
      setPhase("form");
    }
  };

  const footer = (
    <>
      <Button onClick={onClose}>{phase === "installing" ? t("Continue in background", "Seguir en segundo plano") : phase === "done" ? t("Close", "Cerrar") : t("Cancel", "Cancelar")}</Button>
      {phase === "done" && packOut && (
        <Button variant="primary" onClick={() => { select(packOut.instance.id); setView("play"); onClose(); }}>{t("Go to instance", "Ir a la instancia")}</Button>
      )}
      {phase !== "done" && (
        <Button variant="primary" disabled={!canInstall} onClick={() => void run()}>
          <DownloadIcon width={16} height={16} />
          {phase === "installing" ? waiting ? t("Queued", "En cola") : t("Installing", "Instalando") : err ? t("Try again", "Reintentar") : isMod ? t("Install", "Instalar") : t("Install as new instance", "Instalar como nueva instancia")}
        </Button>
      )}
    </>
  );

  return (
    <Dialog wide title={project.name} onClose={onClose} footer={footer}>
      <div className="pd-head">
        <ProjectLogo url={project.logoUrl} name={project.name} size={56} />
        <div className="pd-head-text">
          <span className="pd-by">{t("by", "de")} {project.author}</span>
          <span className="pd-stats"><DownloadIcon width={13} height={13} /> {formatDownloads(project.downloads, language)}</span>
          <ExternalLink href={project.url}>{t("View on Modrinth", "Ver en Modrinth")}</ExternalLink>
        </div>
      </div>
      <p className="pd-summary">{project.summary}</p>

      {phase !== "done" && (
        <div className="form pd-form">
          {isMod ? (
            <Field label={t("Install into", "Instalar en")}>
              {instances.length === 0 ? (
                <p className="field-hint field-hint-err" role="alert">{t("Create an instance first.", "Primero creá una instancia.")}</p>
              ) : (
                <select className="input" value={targetId} disabled={phase === "installing"} aria-label={t("Target instance", "Instancia de destino")} onChange={(e) => setTargetId(e.target.value)}>
                  {instances.map((i) => <option key={i.id} value={i.id}>{i.name} · {i.mcVersion} · {LOADER_LABEL[i.loader]}</option>)}
                </select>
              )}
            </Field>
          ) : (
            <Field label={t("Instance name", "Nombre de la instancia")} hint={t("Leave empty to use the pack name.", "Dejalo vacío para usar el nombre del modpack.")}>
              <input className="input" value={packName} onChange={(e) => setPackName(e.target.value)} placeholder={project.name} maxLength={32} autoComplete="off" disabled={phase === "installing"} />
            </Field>
          )}
          {vanilla && (
            <div className="notice notice-warn" role="alert"><AlertIcon width={16} height={16} /><p>{t("This instance is Vanilla; choose Fabric, Quilt, Forge or NeoForge to install mods.", "Esta instancia es Vanilla; elegí Fabric, Quilt, Forge o NeoForge para instalar mods.")}</p></div>
          )}
          {busy && (
            <div className="notice notice-warn" role="alert"><AlertIcon width={16} height={16} /><p>{t("The game is running. Stop it before changing its mods.", "El juego está en ejecución. Cerralo antes de cambiar sus mods.")}</p></div>
          )}
          {!vanilla && (
            <Field label={isMod ? t("Version", "Versión") : t("Pack version", "Versión del modpack")}>
              {loadErr ? (
                <p className="field-hint field-hint-err" role="alert">{loadErr} <button type="button" className="link" onClick={() => setAttempt((n) => n + 1)}>{t("Retry", "Reintentar")}</button></p>
              ) : !versions ? (
                <select className="input" disabled aria-busy="true"><option>{t("Loading versions", "Cargando versiones")}</option></select>
              ) : versions.length === 0 ? (
                <p className="field-hint field-hint-err" role="alert">{t("No version fits this Minecraft version and loader.", "Ninguna versión sirve para esta versión de Minecraft y loader.")}</p>
              ) : (
                <select className="input" value={versionId} disabled={phase === "installing"} aria-label={t("Version", "Versión")} onChange={(e) => setVersionId(e.target.value)}>
                  {versions.map((v) => <option key={v.id} value={v.id}>{REL[v.releaseType]} · {v.name || v.versionNumber}</option>)}
                </select>
              )}
            </Field>
          )}
          {ver && !vanilla && (
            <dl className="fmeta">
              <div><dt>{t("Type", "Tipo")}</dt><dd><span className="tag-pill" data-kind={ver.releaseType}>{REL[ver.releaseType]}</span></dd></div>
              <div><dt>Minecraft</dt><dd>{ver.gameVersions.slice(0, 4).join(", ")}{ver.gameVersions.length > 4 ? ` +${ver.gameVersions.length - 4}` : ""}</dd></div>
              <div><dt>{t("Size", "Tamaño")}</dt><dd>{formatBytes(ver.size, language)}</dd></div>
              <div><dt>{t("Date", "Fecha")}</dt><dd>{formatDate(ver.date, language)}</dd></div>
            </dl>
          )}
          {job && phase === "form" && <p className="field-hint" role="status">{t(`It will start after ${job.title} finishes.`, `Va a empezar cuando termine ${job.title}.`)}</p>}
          {err && <p className="form-err" role="alert">{err}</p>}
        </div>
      )}

      {phase === "installing" && <JobProgress title={jobTitle} steps={!isMod} />}

      {phase === "done" && modOut && (
        <div className="pd-result">
          <div className="notice notice-ok" role="status">
            <CheckIcon width={16} height={16} />
            <div>
              <p>{t(`Installed into ${target?.name}:`, `Instalado en ${target?.name}:`)}</p>
              <ul className="plain-list">{modOut.installed.map((n) => <li key={n}><b>{n}</b></li>)}</ul>
            </div>
          </div>
          {modOut.failed.length > 0 && (
            <div className="notice notice-warn" role="alert"><AlertIcon width={16} height={16} /><ul className="plain-list">{modOut.failed.map((f) => <li key={f}>{f}</li>)}</ul></div>
          )}
        </div>
      )}
      {phase === "done" && packOut && (
        <div className="pd-result">
          <div className="notice notice-ok" role="status">
            <CheckIcon width={16} height={16} />
            <p>{t(`${packOut.packName} is ready as ${packOut.instance.name}: ${packOut.installed} of ${packOut.total} files installed.`, `${packOut.packName} está listo como ${packOut.instance.name}: ${packOut.installed} de ${packOut.total} archivos instalados.`)}</p>
          </div>
        </div>
      )}
    </Dialog>
  );
}
