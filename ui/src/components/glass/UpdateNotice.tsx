import { useUpdater } from "../../hooks/useUpdater";
import { useLanguage, tx } from "../../lib/language";
import { Button } from "./Glass";

/** Glass card, bottom right: an update is downloading, ready, or waiting for a manual download. */
export function UpdateNotice() {
  const { state, noticeVisible, gameRunning, restart, retry, download, dismissNotice } = useUpdater();
  const { language } = useLanguage();
  const downloading = state.kind === "downloading";
  const restarting = state.kind === "restarting";
  const failed = state.kind === "error" && state.stage === "install";
  if (!(downloading || restarting || (noticeVisible && (state.kind === "ready" || state.kind === "available" || failed)))) return null;

  const v = state.info.version;
  const ready = state.kind === "ready";
  const pct = state.kind === "downloading" && state.progress !== null ? Math.round(state.progress * 100) : null;

  const title = failed
    ? tx(language, `Couldn't install ${v} yet`, `Todavía no se pudo instalar ${v}`)
    : restarting
    ? tx(language, `Installing ${v}`, `Instalando ${v}`)
    : downloading
    ? tx(language, `Downloading ${v}`, `Descargando ${v}`)
    : ready
      ? tx(language, `Version ${v} is ready`, `La versión ${v} está lista`)
      : tx(language, `Version ${v} is available`, `La versión ${v} está disponible`);
  const hint = state.kind === "error"
    ? state.message
    : state.kind === "restarting"
    ? state.kept > 0
      ? tx(language, "The server is still on while the launcher updates.", "El servidor sigue encendido mientras se actualiza el launcher.")
      : tx(language, "Just a moment.", "Un momento.")
    : downloading
    ? pct === null ? tx(language, "Just a moment.", "Un momento.") : `${pct}%`
    : ready
      ? gameRunning
        ? tx(language, "Restart after you close the game.", "Reiniciá cuando cierres el juego.")
        : tx(language, "Restart to update. Running servers stay on.", "Reiniciá para actualizar. Los servidores siguen encendidos.")
      : tx(language, "Download it now or later.", "Descargala ahora o más tarde.");

  return (
    <div className="update-notice glass" role={failed ? "alert" : "status"} aria-live={failed ? "assertive" : "polite"} data-state={state.kind}>
      <span className="update-glyph" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          {failed ? <path d="M12 7v6m0 4h.01" /> : ready ? <path d="m5 12.5 4.5 4.5L19 7.5" /> : <path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 20h14" />}
        </svg>
      </span>
      <div className="update-notice-text">
        <b>{title}</b>
        <span>{hint}</span>
        {downloading && (
          <span className="update-bar" role="progressbar" aria-label={tx(language, "Update download", "Descarga de la actualización")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} data-indeterminate={pct === null || undefined}>
            <span style={{ width: `${pct ?? 100}%` }} />
          </span>
        )}
      </div>
      {!downloading && !restarting && (
        <div className="update-notice-actions">
          <Button variant="ghost" onClick={dismissNotice}>{tx(language, "Later", "Más tarde")}</Button>
          {failed ? (
            <Button variant="primary" onClick={retry}>{tx(language, "Retry", "Reintentar")}</Button>
          ) : ready ? (
            <Button variant="primary" disabled={gameRunning} onClick={restart}>{tx(language, "Restart now", "Reiniciar ahora")}</Button>
          ) : (
            <Button variant="primary" onClick={download}>{tx(language, "Download", "Descargar")}</Button>
          )}
        </div>
      )}
    </div>
  );
}
