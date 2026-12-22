import { useUpdater } from "../../hooks/useUpdater";
import { useLanguage, tx } from "../../lib/language";
import { Button } from "./Glass";

/** Quiet glass card, bottom right: an update is ready (or waiting for a manual download). */
export function UpdateNotice() {
  const { state, noticeVisible, gameRunning, restart, download, dismissNotice } = useUpdater();
  const { language } = useLanguage();
  if (!noticeVisible || (state.kind !== "ready" && state.kind !== "available")) return null;

  const v = state.info.version;
  const ready = state.kind === "ready";

  return (
    <div className="update-notice glass" role="status" aria-live="polite">
      <div className="update-notice-text">
        <b>{ready ? tx(language, `Update ${v} ready`, `Actualización ${v} lista`) : tx(language, `Update ${v} available`, `Actualización ${v} disponible`)}</b>
        <span>
          {ready
            ? gameRunning
              ? tx(language, "Restart after you close the game.", "Reiniciá cuando cierres el juego.")
              : tx(language, "Restart to update.", "Reiniciá para actualizar.")
            : tx(language, "Download it now or later.", "Descargala ahora o más tarde.")}
        </span>
      </div>
      <div className="update-notice-actions">
        <Button variant="ghost" onClick={dismissNotice}>{tx(language, "Later", "Más tarde")}</Button>
        {ready ? (
          <Button variant="primary" disabled={gameRunning} onClick={restart}>{tx(language, "Restart now", "Reiniciar ahora")}</Button>
        ) : (
          <Button variant="primary" onClick={download}>{tx(language, "Download", "Descargar")}</Button>
        )}
      </div>
    </div>
  );
}
