import { useCallback, useEffect, useRef, useState } from "react";
import { formatBytes } from "../../lib/format";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { Instance, Screenshot } from "../../lib/types";
import { Button, Dialog } from "../glass/Glass";

/** Thumbnails are asked for as their frame comes into view: a gallery can hold hundreds. */
function Thumb({ instanceId, shot, cache }: { instanceId: string; shot: Screenshot; cache: Map<string, string> }) {
  const { language } = useLanguage();
  const [src, setSrc] = useState<string | null>(cache.get(shot.name) ?? null);
  const [failed, setFailed] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || src) return;
    let alive = true;
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      ipc.screenshotThumbnail(instanceId, shot.name).then(
        (url) => { cache.set(shot.name, url); if (alive) setSrc(url); },
        () => alive && setFailed(true),
      );
    }, { rootMargin: "160px" });
    seen.observe(el);
    return () => { alive = false; seen.disconnect(); };
  }, [instanceId, shot.name, src, cache]);
  return (
    <span ref={box} className="shot-frame" data-ready={!!src}>
      {src ? <img src={src} alt="" /> : failed ? <span className="shot-broken">{tx(language, "Cannot be shown", "No se puede mostrar")}</span> : null}
    </span>
  );
}

export function ScreenshotsDialog({ inst, onClose }: { inst: Instance; onClose: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [list, setList] = useState<Screenshot[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [full, setFull] = useState<{ name: string; src: string | null; error: string | null } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [backToDelete, setBackToDelete] = useState(false);
  const cancelConfirm = () => { setConfirm(false); setBackToDelete(true); };
  // The question replaced the Delete button: put the focus back on it.
  useEffect(() => {
    if (confirm || !backToDelete) return;
    document.querySelector<HTMLElement>("[data-del]")?.focus();
    setBackToDelete(false);
  }, [confirm, backToDelete]);
  const [busy, setBusy] = useState(false);
  const cache = useRef(new Map<string, string>()).current;
  const grid = useRef<HTMLUListElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  /** The shot to focus when the grid comes back. */
  const returnTo = useRef<string | null>(null);

  const load = useCallback(() => {
    setList(null);
    setError(null);
    ipc.screenshotsList(inst.id).then(
      (l) => setList([...l].sort((a, b) => b.taken - a.taken)),
      (e) => setError(toAppError(e).message),
    );
  }, [inst.id]);
  useEffect(load, [load]);

  const index = list?.findIndex((s) => s.name === open) ?? -1;
  const shot = index >= 0 ? list![index]! : null;

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setFull({ name: open, src: null, error: null });
    ipc.screenshotImage(inst.id, open).then(
      (src) => alive && setFull({ name: open, src, error: null }),
      (e) => alive && setFull({ name: open, src: null, error: toAppError(e).message }),
    );
    return () => { alive = false; };
  }, [inst.id, open]);

  useEffect(() => {
    if (open) return void stage.current?.focus();
    if (!returnTo.current) return;
    grid.current?.querySelector<HTMLElement>(`[data-shot="${CSS.escape(returnTo.current)}"]`)?.focus();
    returnTo.current = null;
  }, [open]);

  const show = (name: string) => { setConfirm(false); setError(null); setOpen(name); };
  const close = () => { returnTo.current = open; setConfirm(false); setError(null); setOpen(null); };
  const move = (by: number) => {
    const next = list?.[index + by];
    if (next) show(next.name);
  };

  const date = (s: Screenshot) => new Date(s.taken * 1000).toLocaleString(language === "es" ? "es-AR" : "en-US", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

  const remove = async () => {
    if (!shot || !list) return;
    setBusy(true);
    setError(null);
    try {
      await ipc.screenshotDelete(inst.id, shot.name);
      cache.delete(shot.name);
      const next = list.filter((s) => s.name !== shot.name);
      setList(next);
      setConfirm(false);
      setOpen(next[Math.min(index, next.length - 1)]?.name ?? null);
    } catch (e) {
      setError(toAppError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const openFolder = () => ipc.screenshotsOpen(inst.id).catch((e) => setError(toAppError(e).message));

  return (
    <Dialog
      wide
      className="dialog-xwide"
      title={t(`Screenshots of ${inst.name}`, `Capturas de ${inst.name}`)}
      // Escape steps back from a picture before it closes the gallery.
      onClose={() => (confirm ? cancelConfirm() : open ? close() : onClose())}
      footer={
        confirm && shot ? (
          <div className="confirm-bar">
            <span role="alert">{t("Delete this screenshot for good? It does not go to the recycle bin.", "¿Borrar esta captura para siempre? No va a la papelera.")}</span>
            <Button autoFocus onClick={cancelConfirm}>{t("Cancel", "Cancelar")}</Button>
            <Button variant="danger" disabled={busy} onClick={() => void remove()}>{t("Delete screenshot", "Borrar captura")}</Button>
          </div>
        ) : (
          <>
            {shot ? (
              <>
                <Button className="foot-start" onClick={close}>{t("All screenshots", "Todas las capturas")}</Button>
                <Button data-del="" onClick={() => setConfirm(true)}>{t("Delete", "Borrar")}</Button>
              </>
            ) : null}
            <Button onClick={() => void openFolder()}>{t("Open folder", "Abrir carpeta")}</Button>
            <Button variant="primary" onClick={onClose}>{t("Close", "Cerrar")}</Button>
          </>
        )
      }
    >
      {error && (
        <div className="notice notice-err shots-error" role="alert">
          <div>{error}</div>
          {list === null && <Button onClick={load}>{t("Try again", "Reintentar")}</Button>}
        </div>
      )}
      {list === null && !error && (
        <div role="status">
          <span className="sr-only">{t("Loading screenshots", "Cargando capturas")}</span>
          <ul className="shots" aria-hidden="true">{[0, 1, 2, 3, 4, 5].map((i) => <li key={i}><span className="shot-frame" /></li>)}</ul>
        </div>
      )}
      {list?.length === 0 && (
        <div className="void">
          <h3>{t("No screenshots yet", "Todavía no hay capturas")}</h3>
          <p>{t("Press F2 in the game and they will show up here.", "Apretá F2 en el juego y van a aparecer acá.")}</p>
        </div>
      )}
      {!!list?.length && !shot && (
        <ul ref={grid} className="shots">
          {list.map((s) => (
            <li key={s.name}>
              <button type="button" data-shot={s.name} onClick={() => show(s.name)} aria-label={t(`Screenshot of ${date(s)}`, `Captura del ${date(s)}`)}>
                <Thumb instanceId={inst.id} shot={s} cache={cache} />
                <span className="shot-date">{date(s)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {shot && (
        <div
          ref={stage}
          className="viewer"
          tabIndex={-1}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") { e.preventDefault(); move(-1); }
            if (e.key === "ArrowRight") { e.preventDefault(); move(1); }
          }}
        >
          <div className="viewer-pic">
            {full?.name === shot.name && full.src ? <img src={full.src} alt={t(`Screenshot of ${date(shot)}`, `Captura del ${date(shot)}`)} />
              : full?.name === shot.name && full.error ? <p className="form-err" role="alert">{full.error}</p>
              : <p className="field-hint" role="status">{t("Loading…", "Cargando…")}</p>}
          </div>
          <div className="viewer-bar">
            <Button disabled={index <= 0} onClick={() => move(-1)}>{t("Newer", "Más nueva")}</Button>
            <p><strong>{date(shot)}</strong><span>{index + 1} / {list!.length}, {formatBytes(shot.size, language)}</span></p>
            <Button disabled={index >= list!.length - 1} onClick={() => move(1)}>{t("Older", "Más vieja")}</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
