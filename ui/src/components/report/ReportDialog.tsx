import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { copyText } from "../../lib/clipboard";
import { codeText } from "../../lib/errorText";
import { useInlineConfirm } from "../../lib/inlineConfirm";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import {
  CONTACT_EMAIL, MAX_COMMENT, eraseFailText, fmtBytes, NEAR_LIMIT, PRIVACY_URL, clock, defaultInclude, hasComment, isReportCode, optionalSections, retryAfter, sendBlock, sendBytes,
} from "../../lib/report";
import type { ReportPreview, ReportReceipt, ReportScope, ReportSectionName } from "../../lib/types";
import { ExternalLink } from "../cf/ExternalLink";
import { Button, Dialog } from "../glass/Glass";
import "./report.css";

interface Props {
  scope: ReportScope;
  /** A `rust_*` code of the exit that led here. */
  reason?: string;
  exitCode?: number;
  onClose: () => void;
  /** A report was sent: lets "My reports" refresh. */
  onSent?: (r: ReportReceipt) => void;
}

type Phase = "loading" | "ready" | "sending" | "done";
interface Failure { code: string; message: string; detail: string }

/**
 * "Send log": the player sees the exact cleaned text, picks the sections, agrees (box unticked by default) and sends.
 * Nothing leaves before the Send button; Copy and Save file always work as a backup.
 */
export function ReportDialog({ scope, reason, exitCode, onClose, onSent }: Props) {
  const { logs } = useLauncher();
  const { language } = useLanguage();
  const es = language === "es";
  const t = (en: string, esText: string) => tx(language, en, esText);
  const uid = useId();

  const [phase, setPhase] = useState<Phase>("loading");
  const [preview, setPreview] = useState<ReportPreview | null>(null);
  const [include, setInclude] = useState<ReportSectionName[]>([]);
  const [comment, setComment] = useState("");
  const [consent, setConsent] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ReportReceipt | null>(null);
  const [asking, setAsking] = useState(false);
  const [askErase, setAskErase] = useState(false);
  const [erased, setErased] = useState<"no" | "busy" | "yes">("no");
  const [eraseErr, setEraseErr] = useState<string | null>(null);
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);
  const [saved, setSaved] = useState<"ok" | "fail" | null>(null);
  const [codeCopied, setCodeCopied] = useState(false);
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const body = useRef<HTMLDivElement>(null);
  const turn = useRef(0);
  // The console keeps growing while the game runs: read it when asked, not on every line.
  const logsRef = useRef(logs);
  logsRef.current = logs;

  useInlineConfirm(asking, () => setAsking(false));
  useInlineConfirm(askErase, () => setAskErase(false));

  // The draft is built from what the dialog opened with: callers pass a fresh `scope` object on every render, and the
  // preview (with what the player ticked and typed) must not be rebuilt because of that or because the console grows.
  const opened = useRef({ scope, reason, exitCode, language });
  const load = useCallback(async (after?: string) => {
    const { scope, reason, exitCode, language } = opened.current;
    const mine = ++turn.current;
    setPhase("loading");
    setFailure(null);
    try {
      const p = await ipc.reportPreview({
        scope,
        reason,
        exitCode,
        lang: language,
        lines: scope.kind === "instance" ? logsRef.current.map((l) => l.line) : undefined,
      });
      if (mine !== turn.current) return;
      setPreview(p);
      setInclude(defaultInclude(p));
      setNotice(after ?? null);
      setPhase("ready");
    } catch (e) {
      if (mine !== turn.current) return;
      const a = toAppError(e);
      setFailure({ code: a.code ?? "", message: a.message, detail: a.detail ?? "" });
      setPreview(null);
      setPhase("ready");
    }
  }, []);

  useEffect(() => { void load(); return () => { turn.current++; }; }, [load]);

  // The first control of the preview gets the focus once it is there (the footer has it while it builds).
  useEffect(() => {
    if (phase !== "ready" || !preview) return;
    const at = document.activeElement;
    if (!at || at === document.body || at.closest(".dialog-foot")) body.current?.querySelector<HTMLElement>("input:not([disabled]), textarea")?.focus({ preventScroll: true });
  }, [phase, preview]);

  // An answer from the server sits at the end of a long body: bring it into view.
  useEffect(() => {
    if (failure) body.current?.querySelector<HTMLElement>('[role="alert"]')?.scrollIntoView({ block: "center" });
  }, [failure]);

  // The safe action first: after sending, the focus goes to Close, never to Erase.
  useEffect(() => {
    if (phase !== "done") return;
    const close = Array.from(document.querySelectorAll<HTMLElement>(".rp-dialog .dialog-foot button")).find((b) => b.classList.contains("btn-primary"));
    close?.focus();
  }, [phase]);

  // Countdown of a "too many reports" answer.
  useEffect(() => {
    if (until <= Date.now()) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [until]);
  const wait = Math.max(0, Math.ceil((until - now) / 1000));

  const sections = preview ? optionalSections(preview) : [];
  const bytes = preview ? sendBytes(preview, include, comment) : 0;
  const max = preview?.maxBytes ?? 65536;
  const near = bytes >= max * NEAR_LIMIT;
  const over = bytes > max;
  const commentLen = [...comment.trim()].length;
  const tooLong = commentLen > MAX_COMMENT;
  const sending = phase === "sending";
  const unsafe = failure?.code === "report_unsafe";
  const disabledServer = failure?.code === "report_disabled";

  const block = sendBlock({ es, loaded: phase === "ready" && !!preview, consent, wait, disabled: disabledServer, unsafe, tooLong });
  const overBlock = over ? t("The report is over the size limit. Untick a section.", "El reporte pasa el tamaño máximo. Destildá una sección.") : null;
  const why = block ?? overBlock;

  const clearTransient = () => { setFailure((f) => (f && (f.code === "report_too_large" || f.code === "report_unsafe" || f.code === "report_offline" || f.code === "report_server_error") ? null : f)); setCopied(null); setSaved(null); };

  const toggle = (name: ReportSectionName) => {
    setInclude((cur) => (cur.includes(name) ? cur.filter((n) => n !== name) : [...cur, name]));
    clearTransient();
  };

  const requestClose = () => {
    if (sending) return;
    if (phase !== "done" && hasComment(comment)) { setAsking(true); return; }
    onClose();
  };

  const copy = async () => {
    if (!preview) return;
    try {
      const text = await ipc.reportText(preview.draftId, include, comment.trim() || undefined);
      setCopied((await copyText(text)) ? "ok" : "fail");
    } catch (e) {
      const a = toAppError(e);
      if (a.code === "report_draft_expired") void load(t("The preview was too old, so it was built again. Review it before sending.", "La vista previa venció y se armó de nuevo. Revisala antes de enviar."));
      else setCopied("fail");
    }
    window.setTimeout(() => setCopied(null), 2400);
  };

  const save = async () => {
    if (!preview) return;
    try {
      // The backend opens the save dialog; `false` means the player cancelled, which is neither a success nor an error.
      const done = await ipc.reportSaveFile(preview.draftId, include, comment.trim() || undefined);
      if (!done) return;
      setSaved("ok");
    } catch (e) {
      const a = toAppError(e);
      if (a.code === "report_draft_expired") void load(t("The preview was too old, so it was built again. Review it before sending.", "La vista previa venció y se armó de nuevo. Revisala antes de enviar."));
      else setSaved("fail");
    }
    window.setTimeout(() => setSaved(null), 2400);
  };

  const send = async () => {
    if (!preview || why) return;
    setPhase("sending");
    setFailure(null);
    setNotice(null);
    try {
      const r = await ipc.reportSend({ draftId: preview.draftId, include, comment: comment.trim() || undefined, consent });
      setReceipt(r);
      setPhase("done");
      onSent?.(r);
    } catch (e) {
      const a = toAppError(e);
      if (a.code === "report_draft_expired") {
        setConsent(false);
        await load(t("The preview was too old, so it was built again. Review it and tick the box again.", "La vista previa venció y se armó de nuevo. Revisala y volvé a marcar la casilla."));
        return;
      }
      if (a.code === "report_rate_limited") {
        const secs = retryAfter(a.detail);
        if (secs > 0) { setUntil(Date.now() + secs * 1000); setNow(Date.now()); }
      }
      setFailure({ code: a.code ?? "", message: a.message, detail: a.detail ?? "" });
      setPhase("ready");
    }
  };

  const erase = async () => {
    if (!receipt) return;
    setAskErase(false);
    setErased("busy");
    setEraseErr(null);
    try {
      await ipc.reportErase(receipt.code);
      setErased("yes");
    } catch (e) {
      setErased("no");
      void e;
      setEraseErr(eraseFailText(es));
    }
  };

  const copyCode = async () => {
    if (!receipt) return;
    setCodeCopied(await copyText(receipt.code));
    window.setTimeout(() => setCodeCopied(false), 2400);
  };

  // The alert already says it: the footer line would repeat the same thing.
  const echoed = !!failure && ["report_disabled", "report_unsafe", "report_rate_limited"].includes(failure.code);
  const failText = failure ? (isReportCode(failure.code) ? codeText(failure.code, failure.detail, es) : null) ?? failure.message : "";

  /* ---------------------------------------------------------------- body */
  let content;
  if (phase === "done" && receipt) {
    content = (
      <div className="rp-done" aria-live="polite">
        <p className="rp-done-lead">{erased === "yes" ? t("Report erased.", "Reporte borrado.") : t("Thank you. We will look into it.", "Gracias. Lo vamos a revisar.")}</p>
        <div className="rp-code" data-erased={erased === "yes" || undefined}>
          <output className="rp-code-text" aria-label={t("Tracking code", "Código de seguimiento")}>{receipt.code}</output>
          <Button onClick={() => void copyCode()} disabled={erased === "yes"}>{codeCopied ? t("Copied", "Copiado") : t("Copy code", "Copiar código")}</Button>
        </div>
        {erased !== "yes" && (
          <p className="dialog-text">
            {t(
              `Save this code: with it you can ask us to erase the report. It is kept ${receipt.retentionDays} days and then removed by itself.`,
              `Guardá este código: con él podés pedir que borremos el reporte. Se conserva ${receipt.retentionDays} días y después se elimina solo.`,
            )}
          </p>
        )}
        {erased !== "yes" && !receipt.canErase && (
          <p className="notice notice-warn" role="note">{t(`This computer cannot erase it by itself. Write to ${CONTACT_EMAIL} with your code.`, `Desde esta computadora no se puede borrar solo. Escribí a ${CONTACT_EMAIL} con tu código.`)}</p>
        )}
        {eraseErr && <p className="form-err" role="alert">{eraseErr}</p>}
      </div>
    );
  } else {
    content = (
      <div ref={body} className="rp" aria-busy={phase === "loading" || sending || undefined}>
        <p className="dialog-text rp-lead">
          {t(
            "This sends an anonymous report to Litoral Labs so we can find out why something failed. What you see below is exactly what would be sent; nothing leaves until you press Send.",
            "Esto manda un reporte anónimo a Litoral Labs para saber por qué falló algo. Lo que ves abajo es exactamente lo que se enviaría; no sale nada hasta que toques Enviar.",
          )}
        </p>
        <p className="field-hint rp-not">
          {t("Not included: your account, passwords, your system user name or your IP address.", "No incluye: tu cuenta, contraseñas, tu nombre de usuario del sistema ni tu dirección IP.")}
        </p>

        {phase === "loading" && (
          <div className="rp-skel" role="status">
            <span className="rp-skel-text">{t("Building the preview\u2026", "Armando la vista previa\u2026")}</span>
            <span className="skel-block" style={{ height: 14, width: "42%" }} />
            <span className="skel-block" style={{ height: 76 }} />
            <span className="skel-block" style={{ height: 14, width: "34%" }} />
            <span className="skel-block" style={{ height: 76 }} />
          </div>
        )}

        {notice && <p className="notice notice-warn" role="status">{notice}</p>}

        {phase !== "loading" && !preview && failure && (
          <div className="notice notice-err" role="alert">
            <div>
              <p>{failText}</p>
              <div className="rp-inline"><Button onClick={() => void load()}>{t("Try again", "Reintentar")}</Button></div>
            </div>
          </div>
        )}

        {preview && phase !== "loading" && (
          <>
            <p className="notice notice-ok rp-clean" role="note">
              <span>
                {t(
                  `We already removed tokens, user folders in paths, names and IP addresses${preview.redactions > 0 ? ` (${preview.redactions} ${preview.redactions === 1 ? "change" : "changes"})` : ""}. Still, read it: if something personal is left, untick that section or do not send.`,
                  `Ya sacamos tokens, carpetas de usuario en las rutas, nombres y direcciones IP${preview.redactions > 0 ? ` (${preview.redactions} ${preview.redactions === 1 ? "cambio" : "cambios"})` : ""}. Igual leelo: si queda algo personal, destildá esa sección o no lo envíes.`,
                )}
              </span>
            </p>

            {sections.length === 0 && (
              <p className="notice notice-warn" role="status">{t("There are no logs for this instance. Only your system data would be sent.", "No hay registros de esta instancia; se enviarán solo los datos del equipo.")}</p>
            )}

            {preview.sections.map((s) => {
              const always = s.name === "system";
              const on = always || include.includes(s.name);
              const id = `${uid}-${s.name}`;
              return (
                <section key={s.name} className="rp-sec" data-off={!on || undefined} aria-labelledby={`${id}-l`}>
                  <div className="rp-sec-head">
                    <label className="check-row rp-check">
                      <input type="checkbox" checked={on} disabled={always || sending} onChange={() => toggle(s.name)} aria-describedby={`${id}-m`} />
                      <b id={`${id}-l`}>{localizedLabel(s.label, es)}</b>
                    </label>
                    <span id={`${id}-m`} className="rp-meta">
                      {[always ? t("always sent", "siempre se envía") : on ? "" : t("not sent", "no se envía"), `${s.lines} ${s.lines === 1 ? t("line", "línea") : t("lines", "líneas")}`, fmtBytes(s.bytes, language)].filter(Boolean).join(" \u00b7 ")}
                    </span>
                  </div>
                  <pre className="rp-box mono" tabIndex={0} aria-label={t(`Exact text: ${localizedLabel(s.label, false)}`, `Texto exacto: ${localizedLabel(s.label, true)}`)}>{s.text || t("(empty)", "(vacío)")}</pre>
                </section>
              );
            })}

            <div className="rp-size" data-near={near || undefined} data-over={over || undefined}>
              <span>{t("Size", "Tamaño")}: <b>{fmtBytes(bytes, language)}</b> {t("of", "de")} {fmtBytes(max, language)}</span>
              <span className="rp-bar" role="progressbar" aria-label={t("Report size", "Tamaño del reporte")} aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.min(bytes, max)}><i style={{ width: `${Math.min(100, (bytes / max) * 100)}%` }} /></span>
              {near && !over && <small>{t("Close to the limit.", "Cerca del límite.")}</small>}
            </div>

            <div className="field">
              <label className="field-label" htmlFor={`${uid}-c`}>{t("Comment (optional)", "Comentario (opcional)")}</label>
              <textarea
                id={`${uid}-c`}
                className="input rp-comment"
                rows={3}
                value={comment}
                disabled={sending}
                aria-invalid={tooLong || undefined}
                aria-describedby={`${uid}-ch`}
                onChange={(e) => { setComment(e.target.value); setFailure((f) => (f?.code === "report_too_large" ? null : f)); }}
                placeholder={t("What were you doing when it failed?", "¿Qué estabas haciendo cuando falló?")}
              />
              <p id={`${uid}-ch`} className="field-hint rp-count" data-over={tooLong || undefined}>
                <span>{t("Do not write personal data.", "No escribas datos personales.")}</span>
                <span className="rp-num">{commentLen}/{MAX_COMMENT}</span>
              </p>
            </div>

            <div className="rp-consent">
              <label className="check-row">
                <input type="checkbox" checked={consent} disabled={sending} onChange={(e) => setConsent(e.target.checked)} />
                <span>
                  {t(
                    "I agree to send this log to Litoral Labs to diagnose the failure. It is kept 30 days and I can ask to erase it with my code. It has no personal data.",
                    "Acepto enviar este registro a Litoral Labs para diagnosticar el fallo. Se guarda 30 días y puedo pedir que lo borren con mi código. No tiene datos personales.",
                  )}
                </span>
              </label>
              <ExternalLink href={PRIVACY_URL} className="rp-privacy">{t("Privacy policy", "Política de privacidad")}</ExternalLink>
            </div>

            {failure && (
              <div className="notice notice-err" role="alert">
                <div>
                  <p>{failure.code === "report_rate_limited" && wait > 0 ? t(`You already sent several reports. You can try again in ${clock(wait)}.`, `Ya enviaste varios reportes. Podés reintentar en ${clock(wait)}.`) : failText}</p>
                  {(failure.code === "report_offline" || failure.code === "report_server_error") && (
                    <div className="rp-inline">
                      <Button onClick={() => void send()} disabled={!!why}>{t("Try again", "Reintentar")}</Button>
                      <span className="field-hint">{t("Copy or Save file keep your log safe meanwhile.", "Mientras tanto, Copiar o Guardar archivo guardan tu registro.")}</span>
                    </div>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  /* -------------------------------------------------------------- footer */
  let footer;
  if (phase === "done") {
    footer = askErase ? (
      <div className="dl-controls" role="group" aria-label={t("Confirm erase", "Confirmar borrado")}>
        <span className="field-hint">{t("Erase this report from our server?", "¿Borrar este reporte de nuestro servidor?")}</span>
        <Button onClick={() => setAskErase(false)}>{t("No", "No")}</Button>
        <Button variant="danger" onClick={() => void erase()}>{t("Yes, erase", "Sí, borrar")}</Button>
      </div>
    ) : (
      <>
        {receipt?.canErase && erased !== "yes" && (
          <Button variant="danger" disabled={erased === "busy"} onClick={() => setAskErase(true)}>{erased === "busy" ? t("Erasing\u2026", "Borrando\u2026") : t("Erase my report", "Borrar mi reporte")}</Button>
        )}
        <Button variant="primary" onClick={onClose}>{t("Close", "Cerrar")}</Button>
      </>
    );
  } else if (asking) {
    footer = (
      <div className="dl-controls" role="group" aria-label={t("Confirm discard", "Confirmar descarte")}>
        <span className="field-hint">{t("Discard what you wrote?", "¿Descartar lo que escribiste?")}</span>
        <Button onClick={() => setAsking(false)}>{t("No", "No")}</Button>
        <Button variant="danger" onClick={onClose}>{t("Yes, discard", "Sí, descartar")}</Button>
      </div>
    );
  } else {
    footer = (
      <>
        {phase !== "loading" && preview && why && !echoed && <p id={`${uid}-why`} className="rp-why" role="status">{why}</p>}
        <Button onClick={requestClose} disabled={sending}>{t("Cancel", "Cancelar")}</Button>
        <Button onClick={() => void save()} disabled={!preview || phase !== "ready"} data-state={saved ?? undefined}>
          {saved === "ok" ? t("Saved", "Guardado") : saved === "fail" ? t("Could not save", "No se pudo guardar") : t("Save file", "Guardar archivo")}
        </Button>
        <Button onClick={() => void copy()} disabled={!preview || phase !== "ready"} data-state={copied ?? undefined}>
          {copied === "ok" ? t("Copied", "Copiado") : copied === "fail" ? t("Copy failed", "No se pudo copiar") : t("Copy", "Copiar")}
        </Button>
        <Button variant="primary" onClick={() => void send()} disabled={!!why || sending || phase !== "ready"} aria-describedby={why ? `${uid}-why` : undefined}>
          {sending ? <><span className="rp-spin" aria-hidden="true" /> {t("Sending\u2026", "Enviando\u2026")}</> : t("Send log", "Enviar registro")}
        </Button>
      </>
    );
  }

  return (
    <Dialog title={phase === "done" ? t("Report sent", "Reporte enviado") : t("Send log", "Enviar registro")} onClose={requestClose} wide className="rp-dialog" footer={footer}>
      {content}
    </Dialog>
  );
}

const localizedLabel = (label: { es: string; en: string }, es: boolean): string => (es ? label.es || label.en : label.en || label.es);
