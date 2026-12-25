import { useCallback, useEffect, useState } from "react";
import { useInlineConfirm } from "../../lib/inlineConfirm";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import { CONTACT_EMAIL, eraseFailText, expiresAt } from "../../lib/report";
import type { ReportReceipt, ReportScope } from "../../lib/types";
import { Button } from "../glass/Glass";
import { ReportDialog } from "./ReportDialog";
import "./report.css";

const LAUNCHER_SCOPE: ReportScope = { kind: "launcher" };

/** Settings -> Help: send a report about the launcher, and the ones this computer sent (with erase). */
export function MyReports() {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [items, setItems] = useState<ReportReceipt[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  useInlineConfirm(asking !== null, () => setAsking(null));

  const reload = useCallback(() => {
    ipc.reportList().then((l) => { setItems(l); setLoadErr(null); }, (e) => setLoadErr(toAppError(e).message));
  }, []);
  useEffect(reload, [reload]);

  const erase = async (code: string) => {
    setAsking(null);
    setBusy(code);
    setErrors((cur) => { const { [code]: _gone, ...rest } = cur; return rest; });
    try {
      await ipc.reportErase(code);
      setItems((cur) => (cur ?? []).filter((r) => r.code !== code));
    } catch (e) {
      void e;
      setErrors((cur) => ({ ...cur, [code]: eraseFailText(language === "es") }));
    } finally {
      setBusy(null);
    }
  };

  const day = (ms: number) => new Date(ms).toLocaleDateString(language === "es" ? "es-AR" : "en-US", { day: "numeric", month: "short", year: "numeric" });

  return (
    <>
      <div className="row">
        <span className="row-text">
          <b>{t("Send a log", "Enviar un registro")}</b>
          <small>{t("Something failed? Send an anonymous report. You review it before it goes.", "¿Algo falló? Mandá un reporte anónimo. Lo revisás antes de que salga.")}</small>
        </span>
        <Button onClick={() => setOpen(true)}>{t("Send log", "Enviar registro")}</Button>
      </div>
      <div className="row row-top rp-mine">
        <span className="row-text rp-mine-body">
          <b id="l-reports">{t("My reports", "Mis reportes")}</b>
          {loadErr ? (
            <span className="form-err" role="alert">{loadErr} <button type="button" className="link" onClick={reload}>{t("Try again", "Reintentar")}</button></span>
          ) : items === null ? (
            <span className="skel-block" style={{ height: 40, width: "100%" }} role="status" aria-label={t("Loading", "Cargando")} />
          ) : items.length === 0 ? (
            <small>{t("You have not sent any report from this computer.", "No enviaste ningún reporte desde esta computadora.")}</small>
          ) : (
            <ul className="rp-list" aria-labelledby="l-reports">
              {items.map((r) => (
                <li key={r.code} className="rp-item">
                  <div className="rp-item-main">
                    <span className="rp-item-code mono">{r.code}</span>
                    <small>{t(`Sent ${day(r.sentAt)}. Removed on ${day(expiresAt(r))}.`, `Enviado el ${day(r.sentAt)}. Se elimina el ${day(expiresAt(r))}.`)}</small>
                    {errors[r.code] && <small className="form-err" role="alert">{errors[r.code]}</small>}
                  </div>
                  {asking === r.code ? (
                    <div className="dl-controls" role="group" aria-label={t("Confirm erase", "Confirmar borrado")}>
                      <span className="field-hint">{t("Erase it?", "¿Borrarlo?")}</span>
                      <Button onClick={() => setAsking(null)}>{t("No", "No")}</Button>
                      <Button variant="danger" onClick={() => void erase(r.code)}>{t("Yes, erase", "Sí, borrar")}</Button>
                    </div>
                  ) : r.canErase ? (
                    <Button disabled={busy === r.code} onClick={() => setAsking(r.code)} aria-label={t(`Erase report ${r.code}`, `Borrar el reporte ${r.code}`)}>
                      {busy === r.code ? t("Erasing\u2026", "Borrando\u2026") : t("Erase", "Borrar")}
                    </Button>
                  ) : (
                    <small className="rp-item-hint">{t(`Write to ${CONTACT_EMAIL}`, `Escribí a ${CONTACT_EMAIL}`)}</small>
                  )}
                </li>
              ))}
            </ul>
          )}
        </span>
      </div>
      {open && <ReportDialog scope={LAUNCHER_SCOPE} onClose={() => setOpen(false)} onSent={reload} />}
    </>
  );
}
