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
 * so a failure leaves the current copy untouched. On success the old Rust error is cleared.
 * One stable wrapper holds every state so the focus never falls out of the block while it changes.
 */
export function RustReinstall({ client, onDone, label, className, asLink, primary }: {
  client: string;
  onDone?: () => void;
  label?: string;
  className?: string;
  /** Idle trigger as an inline link instead of a button. */
  asLink?: boolean;
  /** The main action of its surroundings (an error block), not one more button in a form. */
  primary?: boolean;
}) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { job, queued, runInstall, clearRustError } = useLauncher();
  const [ask, setAsk] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const alive = useRef(true);
  const box = useRef<HTMLDivElement>(null);
  const started = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useInlineConfirm(ask, () => setAsk(false));
  useEffect(() => { if (ask) box.current?.scrollIntoView({ block: "nearest" }); }, [ask]);

  const title = rustJobTitle(language === "es");
  const running = job?.title === title;
  const waiting = !running && queued.some((q) => q.title === title);

  // Once the progress is on screen, the focus goes to its first control (Pause), not to the dialog footer.
  useEffect(() => {
    if (running && started.current) {
      started.current = false;
      box.current?.querySelector<HTMLButtonElement>(".dl-controls button")?.focus();
    }
  }, [running]);

  const start = () => {
    // Hold the focus on the stable wrapper before the confirmation disappears.
    box.current?.focus();
    started.current = true;
    setAsk(false);
    setErr(null);
    setDone(false);
    runInstall(title, false, null, () => ipc.rustReinstall(client), true).then(
      () => {
        clearRustError();
        if (alive.current) setDone(true);
        onDone?.();
      },
      (e) => {
        started.current = false;
        if (isCancelled(e)) return;
        if (alive.current) setErr(toAppError(e).message);
      },
    );
  };

  const open = () => { setErr(null); setDone(false); setAsk(true); };
  const trigger = err ? t("Try again", "Probar de nuevo") : label ?? t("Reinstall client", "Reinstalar cliente");

  return (
    <div ref={box} tabIndex={-1} className={`rt-reinstall ${className ?? ""}`}>
      {running ? (
        <div className="rt-progress">
          <DownloadStatus />
          <DownloadControls />
        </div>
      ) : waiting ? (
        <p className="field-hint" role="status">{t("Waiting for the other download to finish.", "Esperando a que termine la otra descarga.")}</p>
      ) : ask ? (
        <div className="rt-ask" role="group" aria-label={t("Confirm reinstall", "Confirmar reinstalación")}>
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
      ) : (
        <>
          {err && (
            <div className="notice notice-err" role="alert">
              <AlertIcon width={16} height={16} />
              <div><p>{err}</p></div>
            </div>
          )}
          {done && <p className="field-hint" role="status">{t("Rust client reinstalled.", "Cliente Rust reinstalado.")}</p>}
          <div className="rt-actions">
            {asLink ? (
              <button type="button" className="link link-err" onClick={open}>{trigger}</button>
            ) : (
              <Button variant={primary ? "primary" : "glass"} onClick={open}>{trigger}</Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
