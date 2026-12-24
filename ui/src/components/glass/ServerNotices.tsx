import { useEffect, useRef, useState } from "react";
import { useCall } from "../../hooks/useCall";
import { useLauncher } from "../../hooks/useLauncher";
import { usePublicStatus, useServerState } from "../../hooks/useServer";
import { useUpdater } from "../../hooks/useUpdater";
import { ipc } from "../../lib/ipc";
import { useLanguage, tx } from "../../lib/language";
import { dismissNotice, dismissedNotice, sanctionUntil, serverStore, versionBelow } from "../../lib/server";

/**
 * Below the title bar: the administrators' notice, a sanction or a required update.
 * The last two open a dialog once; closing it leaves the launcher usable offline.
 */
export function ServerNotices() {
  usePublicStatus();
  const { status, sanction, refusedBelow, passwordResetAt } = useServerState();
  const { litoral, useLitoral } = useLauncher();
  const { currentVersion } = useUpdater();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { call, voice, hangUp, leaveVoice } = useCall();
  const [dismissed, setDismissed] = useState(() => dismissedNotice(window.localStorage));

  useEffect(() => serverStore.running(currentVersion), [currentVersion]);

  const outdated = refusedBelow !== null || versionBelow(currentVersion, status?.minVersion);
  const blocked = litoral && sanction ? "sanction" : outdated ? "update" : null;
  const [closed, setClosed] = useState<string | null>(null);

  // Nothing online stays open for a refused account or launcher. Hosted servers are left alone.
  useEffect(() => {
    if (!blocked) return;
    if (voice.phase !== "idle") leaveVoice();
    if (call.phase !== "idle") hangUp();
  }, [blocked, voice.phase, call.phase, leaveVoice, hangUp]);

  const notice = status?.notice;
  const noticeShown = notice && notice.id !== dismissed && (notice.expiresAt === null || notice.expiresAt * 1000 > Date.now());

  return (
    <>
      {blocked && (
        <div className="srv-band" data-level="warning" role="status">
          <p>
            {blocked === "sanction"
              ? t("Your Litoral account is blocked. You can still play offline.", "Tu cuenta Litoral está bloqueada. Podés seguir jugando sin conexión.")
              : t("Update the launcher to use online features.", "Actualizá el launcher para usar las funciones en línea.")}
          </p>
          <button type="button" className="link" onClick={() => setClosed(null)}>{t("Details", "Ver detalle")}</button>
        </div>
      )}
      {litoral && passwordResetAt && (
        <div className="srv-band" data-level="warning" role="status">
          <p>
            {t("An administrator reset your password on", "Un administrador restableció tu contraseña el")}{" "}
            {new Date(passwordResetAt * 1000).toLocaleDateString(language, { day: "numeric", month: "long", year: "numeric" })}.
          </p>
        </div>
      )}
      {noticeShown && (
        <div className="srv-band" data-level={notice.level} role={notice.level === "warning" ? "alert" : "status"}>
          <p>{notice.text}</p>
          <button
            type="button"
            className="link"
            onClick={() => {
              dismissNotice(window.localStorage, notice.id);
              setDismissed(notice.id);
            }}
          >
            {t("Dismiss", "Descartar")}
          </button>
        </div>
      )}
      {blocked && closed !== blocked && (
        <Gate onClose={() => setClosed(blocked)}>
          {blocked === "sanction" && sanction ? <Sanctioned useLitoral={useLitoral} onClose={() => setClosed(blocked)} /> : <Outdated version={refusedBelow || status?.minVersion || ""} onClose={() => setClosed(blocked)} />}
        </Gate>
      )}
    </>
  );
}

function Gate({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} className="srv-gate glass" aria-labelledby="srv-gate-title" onCancel={(e) => { e.preventDefault(); onClose(); }}>
      {children}
    </dialog>
  );
}

function Sanctioned({ useLitoral, onClose }: { useLitoral: boolean; onClose: () => void }) {
  const { sanction } = useServerState();
  const { chooseLitoral } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  if (!sanction) return null;
  return (
    <>
      <h2 id="srv-gate-title">{sanction.until === null ? t("Account banned", "Cuenta bloqueada") : t("Account suspended", "Cuenta suspendida")}</h2>
      <dl>
        <dt>{t("Until", "Hasta")}</dt>
        <dd>{sanction.until === null ? t("No end date", "Sin fecha de fin") : sanctionUntil(sanction.until, language === "es")}</dd>
        <dt>{t("Reason", "Motivo")}</dt>
        <dd>{sanction.reason ?? t("Not given", "No se indicó")}</dd>
      </dl>
      <p>{t("Friends, chat, communities and voice are off. Your instances and worlds stay on this PC, and you can play offline.", "Amigos, chat, comunidades y voz quedan apagados. Tus instancias y mundos siguen en esta PC, y podés jugar sin conexión.")}</p>
      <div className="srv-gate-actions">
        <button type="button" className="btn" onClick={() => serverStore.clear()}>{t("Check again", "Volver a comprobar")}</button>
        <button type="button" className="btn btn-primary" autoFocus onClick={() => { if (useLitoral) chooseLitoral(false); onClose(); }}>{t("Continue offline", "Seguir sin conexión")}</button>
      </div>
    </>
  );
}

function Outdated({ version, onClose }: { version: string; onClose: () => void }) {
  const { state, gameRunning, check, download, restart } = useUpdater();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [hosting, setHosting] = useState(false);
  useEffect(() => {
    check();
    const look = () => void ipc.serverList().then((l) => setHosting(l.some((s) => s.status !== "stopped")), () => undefined);
    look();
    const timer = window.setInterval(look, 4_000);
    return () => window.clearInterval(timer);
  }, [check]);

  return (
    <>
      <h2 id="srv-gate-title">{t("Update required", "Actualización obligatoria")}</h2>
      <p>
        {t("Online features need version", "Las funciones en línea piden la versión")} {version || t("newer than yours", "más nueva que la tuya")}
        {t(" or newer. Playing and your own servers keep working.", " o una más nueva. Jugar y tus servidores siguen funcionando.")}
      </p>
      {hosting && <p className="srv-gate-hold" role="status">{t("A server is on. It is not stopped for this: update when you turn it off.", "Hay un servidor encendido. No se frena por esto: actualizá cuando lo apagues.")}</p>}
      {state.kind === "downloading" && <p role="status">{t("Downloading", "Descargando")} {state.progress === null ? "" : `${Math.round(state.progress * 100)}%`}</p>}
      {(state.kind === "uptodate" || state.kind === "unreachable") && <p role="status">{t("The new version is not available yet. Try again in a while.", "La versión nueva todavía no está disponible. Probá en un rato.")}</p>}
      <div className="srv-gate-actions">
        <button type="button" className="btn" onClick={onClose}>{t("Later", "Más tarde")}</button>
        {state.kind === "ready" ? (
          <button type="button" className="btn btn-primary" disabled={gameRunning || hosting} onClick={restart}>{t("Restart and update", "Reiniciar y actualizar")}</button>
        ) : state.kind === "available" ? (
          <button type="button" className="btn btn-primary" onClick={download}>{t("Download", "Descargar")}</button>
        ) : state.kind === "uptodate" || state.kind === "unreachable" ? (
          <button type="button" className="btn btn-primary" onClick={check}>{t("Check again", "Volver a buscar")}</button>
        ) : null}
      </div>
    </>
  );
}
