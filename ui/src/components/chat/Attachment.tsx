import { useEffect, useRef, useState } from "react";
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

function ImageAttachment({ a }: { a: ChatAttachment }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const box = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  const [open, setOpen] = useState(false);
  const { file, error, retry } = useAttachment(a, seen);
  const { save, saving } = useSave(a);

  useEffect(() => {
    const el = box.current;
    if (!el || seen) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: "300px" });
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);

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
      {open && file && (
        <Dialog
          wide
          title={a.name}
          onClose={() => setOpen(false)}
          footer={<><Button onClick={() => setOpen(false)}>{t("Close", "Cerrar")}</Button><Button variant="primary" disabled={saving} onClick={() => void save()}>{t("Save", "Guardar")}</Button></>}
        >
          <img className="cimage-full" src={file.url} alt={a.name} />
        </Dialog>
      )}
    </div>
  );
}

function AudioAttachment({ a }: { a: ChatAttachment }) {
  const [wanted, setWanted] = useState(false);
  const { file, error, retry } = useAttachment(a, wanted);
  if (error) return <Failed code={error.code} message={error.message} retry={retry} />;
  return <AudioPlayer src={file?.url ?? null} data={file?.data ?? null} durationMs={a.durationMs} onNeed={() => setWanted(true)} loading={wanted && !file} label={a.name} />;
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
