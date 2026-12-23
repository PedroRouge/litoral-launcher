import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { createPortal } from "react-dom";
import { formatSize, isAudio, isImage } from "../../lib/chat";
import { chatError } from "../../lib/chatText";
import { useLauncher } from "../../hooks/useLauncher";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { ChatAttachment } from "../../lib/types";
import { DownloadIcon, FileIcon } from "../glass/Icons";
import { Button, Dialog } from "../glass/Glass";
import { useAttachment } from "./attachmentStore";
import { AudioPlayer } from "./AudioPlayer";

const AUTO_WAVE_BYTES = 2 * 1024 * 1024;

function useSave(a: ChatAttachment) {
  const { notify } = useLauncher();
  const { language } = useLanguage();
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    try {
      if (await ipc.chatFileSave(a.id, a.name)) notify(tx(language, `Saved ${a.name}.`, `Se guardó ${a.name}.`));
    } catch (e) {
      const err = toAppError(e);
      notify(chatError(language, err.code, err.message), "err");
    } finally {
      setSaving(false);
    }
  };
  return { save, saving };
}

function Failed({ code, message, retry }: { code: string | null; message: string; retry: () => void }) {
  const { language } = useLanguage();
  return (
    <p className="cfail" role="alert">
      {chatError(language, code, message)}
      {code !== "file_gone" && <button type="button" className="clink" onClick={retry}>{tx(language, "Try again", "Reintentar")}</button>}
    </p>
  );
}

/** Turns true once the element comes into view (or within `margin` of it). */
function useSeen(box: RefObject<HTMLElement | null>, margin = "0px") {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el || seen) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: margin });
    io.observe(el);
    return () => io.disconnect();
  }, [seen, margin]);
  return seen;
}

function ImageAttachment({ a }: { a: ChatAttachment }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const box = useRef<HTMLDivElement>(null);
  const seen = useSeen(box, "300px");
  const [open, setOpen] = useState(false);
  const { file, error, retry } = useAttachment(a, seen);
  const { save, saving } = useSave(a);

  if (error) return <Failed code={error.code} message={error.message} retry={retry} />;
  return (
    <div ref={box} className="cimage">
      {file ? (
        <button type="button" onClick={() => setOpen(true)} aria-label={t(`Open ${a.name}`, `Abrir ${a.name}`)}>
          <img src={file.url} alt={a.name} />
        </button>
      ) : (
        <span className="cimage-wait">{t("Loading image…", "Cargando imagen…")}</span>
      )}
      {open && file && createPortal(
        <Dialog
          className="cview"
          title={a.name}
          onClose={() => setOpen(false)}
          footer={<><Button onClick={() => setOpen(false)}>{t("Close", "Cerrar")}</Button><Button variant="primary" disabled={saving} onClick={() => void save()}>{t("Save", "Guardar")}</Button></>}
        >
          <img src={file.url} alt={a.name} />
        </Dialog>,
        // Out of the message: inside it the viewer is trapped and clipped.
        document.querySelector(".window") ?? document.body,
      )}
    </div>
  );
}

function AudioAttachment({ a }: { a: ChatAttachment }) {
  const box = useRef<HTMLDivElement>(null);
  const seen = useSeen(box);
  const [wanted, setWanted] = useState(false);
  // The wave needs the bytes: short recordings load when shown, long files wait for Play.
  const { file, error, retry } = useAttachment(a, wanted || (seen && a.size <= AUTO_WAVE_BYTES));
  if (error) return <Failed code={error.code} message={error.message} retry={retry} />;
  return (
    <div ref={box} className="caudio-box">
      <AudioPlayer src={file?.url ?? null} data={file?.data ?? null} durationMs={a.durationMs} onNeed={() => setWanted(true)} loading={wanted && !file} label={a.name} />
    </div>
  );
}

function FileAttachment({ a }: { a: ChatAttachment }) {
  const { language } = useLanguage();
  const { save, saving } = useSave(a);
  return (
    <div className="cfile">
      <FileIcon width={24} height={24} />
      <span className="cfile-text">
        <strong>{a.name}</strong>
        <span>{formatSize(a.size)}</span>
      </span>
      <button type="button" className="cicon" onClick={() => void save()} disabled={saving} aria-label={tx(language, `Save ${a.name}`, `Guardar ${a.name}`)}>
        <DownloadIcon />
      </button>
    </div>
  );
}

export function Attachment({ a }: { a: ChatAttachment }) {
  if (isImage(a.mime)) return <ImageAttachment a={a} />;
  if (isAudio(a.mime)) return <AudioAttachment a={a} />;
  return <FileAttachment a={a} />;
}
