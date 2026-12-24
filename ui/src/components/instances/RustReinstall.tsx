import { useEffect, useRef, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { useInlineConfirm } from "../../lib/inlineConfirm";
import { ipc, isCancelled, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import { rustJobTitle } from "../../lib/rust";
import { DownloadControls, DownloadStatus } from "../glass/DownloadStatus";
import { Button } from "../glass/Glass";
import { AlertIcon } from "../glass/Icons";

/**
 * "Reinstall the Rust client": inline confirmation, shared progress with pause and cancel, and a clear
 * explanation when a game is still using the client. The backend swaps the folder only at the end,
 * so a failure leaves the current copy untouched.
 */
export function RustReinstall({ client, onDone, label, variant, className, asLink }: {
  client: string;
  onDone?: () => void;
  label?: string;
  variant?: "primary";
  /** Idle trigger as an inline link (error blocks) instead of a button. */
  asLink?: boolean;
  className?: string;
}) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { job, queued, runInstall } = useLauncher();
  const [ask, setAsk] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useInlineConfirm(ask, () => setAsk(false));
  const askRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (ask) askRef.current?.scrollIntoView({ block: "nearest" }); }, [ask]);

  const title = rustJobTitle(language === "es");
  const running = job?.title === title;
  const waiting = !running && queued.some((q) => q.title === title);

  const start = () => {
    setAsk(false);
    setErr(null);
    setDone(false);
    runInstall(title, false, null, () => ipc.rustReinstall(client), true).then(
      () => { if (alive.current) setDone(true); onDone?.(); },
      (e) => {
        if (isCancelled(e)) return;
        const a = toAppError(e);
        if (alive.current) setErr(a.message);
      },
    );
  };

  if (running) {
    return (
      <div className={`rt-progress ${className ?? ""}`}>
        <DownloadStatus />
        <DownloadControls />
      </div>
    );
  }
  if (waiting) return <p className="field-hint" role="status">{t("Waiting for the other download to finish.", "Esperando a que termine la otra descarga.")}</p>;
  if (ask) {
    return (
      <div ref={askRef} className={`rt-ask ${className ?? ""}`} role="group" aria-label={t("Confirm reinstall", "Confirmar reinstalación")}>
        <p className="field-hint">
          {t(
            "The Rust client is downloaded and checked again, then swapped in. Your worlds and instances are not touched, and if it fails the current copy stays.",
            "Se vuelve a descargar y comprobar el cliente Rust y recién después se reemplaza. Tus mundos e instancias no se tocan, y si falla queda la copia actual.",
          )}
        </p>
        <div className="rt-actions">
          <Button onClick={() => setAsk(false)}>{t("Cancel", "Cancelar")}</Button>
          <Button variant="primary" onClick={start}>{t("Reinstall", "Reinstalar")}</Button>
        </div>
      </div>
    );
  }
  return (
    <div className={className}>
      {err && (
        <div className="notice notice-err" role="alert">
          <AlertIcon width={16} height={16} />
          <div>
            <p>{err}</p>
          </div>
        </div>
      )}
      {done && <p className="field-hint" role="status">{t("Rust client reinstalled.", "Cliente Rust reinstalado.")}</p>}
      <div className="rt-actions">
        {asLink ? (
          <button type="button" className="link link-err" onClick={() => { setErr(null); setDone(false); setAsk(true); }}>
            {err ? t("Try again", "Probar de nuevo") : label ?? t("Reinstall client", "Reinstalar cliente")}
          </button>
        ) : (
          <Button variant={variant} onClick={() => { setErr(null); setDone(false); setAsk(true); }}>
            {err ? t("Try again", "Probar de nuevo") : label ?? t("Reinstall client", "Reinstalar cliente")}
          </Button>
        )}
      </div>
    </div>
  );
}
