import { useInlineConfirm } from "../../lib/inlineConfirm";
import { useState } from "react";
import { createPortal } from "react-dom";
import { useLauncher } from "../../hooks/useLauncher";
import { tx, useLanguage } from "../../lib/language";
import { Button, Dialog } from "./Glass";
import { CloseIcon, PauseIcon, PlayIcon } from "./Icons";

/** Name, percentage and bar of the install running in the background. */
export function DownloadStatus({ title }: { title?: string }) {
  const { job, install, paused, queued } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  if (!job) return null;
  const pct = Math.round((install?.progress ?? 0) * 100);
  const label = paused ? t(`Paused: ${job.title}`, `En pausa: ${job.title}`) : title ?? t(`Downloading ${job.title}`, `Descargando ${job.title}`);
  return (
    <span className="dl" data-paused={paused || undefined}>
      <span className="dl-top">
        <span className="dl-name" title={label}>{label}</span>
        <b>{pct}%</b>
      </span>
      <span className="dl-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <i style={{ width: `${pct}%` }} />
      </span>
      {queued.length > 0 && <small className="dl-more">{t(`${queued.length} more waiting`, `${queued.length} más en espera`)}</small>}
    </span>
  );
}

/** Pause / resume and cancel (with a second click to confirm) for the running download. */
export function DownloadControls({ what: given }: { what?: "download" | "import" }) {
  const { job, paused, togglePause, cancelJob } = useLauncher();
  // A background import (Downloads window, other screens) says "import" too, not only the import dialog.
  const what = given ?? (job?.kind === "import" ? "import" : "download");
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  // The job id the player asked to cancel, so the confirmation never carries over to the next download.
  const [asking, setAsking] = useState<number | null>(null);
  useInlineConfirm(asking !== null && asking === job?.id, () => setAsking(null));
  if (!job) return null;
  if (asking === job.id) {
    return (
      <div className="dl-controls" role="group" aria-label={t("Confirm cancel", "Confirmar cancelación")}>
        <span className="field-hint">{what === "import" ? t("Cancel this import?", "¿Cancelar la importación?") : t("Cancel this download?", "¿Cancelar la descarga?")}</span>
        <Button onClick={() => setAsking(null)}>{t("No", "No")}</Button>
        <Button variant="danger" onClick={() => { setAsking(null); void cancelJob(what); }}>{t("Yes, cancel", "Sí, cancelar")}</Button>
      </div>
    );
  }
  return (
    <div className="dl-controls">
      <Button onClick={() => void togglePause()}>
        {paused ? <PlayIcon width={14} height={14} /> : <PauseIcon width={14} height={14} />}
        {paused ? t("Resume", "Reanudar") : t("Pause", "Pausar")}
      </Button>
      <Button onClick={() => setAsking(job.id)}>
        <CloseIcon width={14} height={14} />
        {t("Cancel", "Cancelar")}
      </Button>
    </div>
  );
}

/** The running download and the ones waiting. */
export function DownloadsDialog({ onClose }: { onClose: () => void }) {
  const { job, queued, removeQueued } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  // The sidebar would trap the overlay (it has its own backdrop filter): render over the whole window.
  return createPortal(
    <Dialog title={t("Downloads", "Descargas")} onClose={onClose} footer={<Button onClick={onClose}>{t("Close", "Cerrar")}</Button>}>
      <div className="tools-pane">
        {!job && queued.length === 0 && <p className="muted" role="status">{t("Nothing is downloading.", "No hay descargas en curso.")}</p>}
        {job && (
          <>
            <DownloadStatus />
            <DownloadControls />
          </>
        )}
        {queued.length > 0 && (
          <>
            <h3 className="tools-h">{t("Waiting", "En espera")}</h3>
            <ul className="bk-list">
              {queued.map((q, i) => (
                <li key={q.id} className="bk-row">
                  <span className="bk-main"><b>{q.title}</b><small>{t(`Position ${i + 1}`, `Posición ${i + 1}`)}</small></span>
                  <Button onClick={() => removeQueued(q.id)}>{t("Remove", "Quitar")}</Button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </Dialog>,
    document.querySelector(".window") ?? document.body,
  );
}
