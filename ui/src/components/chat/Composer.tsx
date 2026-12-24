import { drafts } from "../../lib/drafts";
import { useEffect, useRef, useState } from "react";
import type { ClipboardEvent, FormEvent } from "react";
import { ACCEPT, MAX_TEXT, checkFile, formatDuration, formatSize, isAudio, isImage } from "../../lib/chat";
import { chatError } from "../../lib/chatText";
import { toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { ChatMessage, ChatUpload } from "../../lib/types";
import { ClipIcon, CloseIcon, FileIcon, MicIcon, SendIcon, SmileIcon, StopIcon } from "../glass/Icons";
import { AudioPlayer } from "./AudioPlayer";
import { EmojiPicker } from "./EmojiPicker";
import { snippet } from "./MessageItem";
import { useRecorder } from "./useRecorder";

interface Draft {
  name: string;
  mime: string;
  data: ArrayBuffer;
  url: string;
  durationMs?: number;
}

const TYPING_EVERY_MS = 3500;

/** Where the message goes: a friend or a community channel. */
export interface ChatTarget {
  /** Unsent text is kept under this key when switching conversations. */
  key: string;
  placeholder: string;
  send: (text: string, replyTo: number | null) => Promise<unknown>;
  typing: () => Promise<unknown>;
  upload: { to: string; channel?: number };
}

interface Props {
  target: ChatTarget;
  filesEnabled: boolean;
  replyTo: ChatMessage | null;
  replyAuthor: string;
  onCancelReply: () => void;
  onSent: () => void;
  onUpload: (file: ChatUpload, bytes: Uint8Array) => void;
}

export function Composer({ target, filesEnabled, replyTo, replyAuthor, onCancelReply, onSent, onUpload }: Props) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [text, setText] = useState(() => drafts.get(target.key) ?? "");
  const [file, setFile] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [picking, setPicking] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const lastTyping = useRef(0);

  const attach = (name: string, mime: string, data: ArrayBuffer, durationMs?: number) => {
    setError(null);
    setFile({ name, mime, data, durationMs, url: URL.createObjectURL(new Blob([data], { type: mime })) });
  };
  useEffect(() => () => { if (file) URL.revokeObjectURL(file.url); }, [file]);
  useEffect(() => { if (replyTo) input.current?.focus(); }, [replyTo]);
  useEffect(() => input.current?.focus(), []);

  const recorder = useRecorder(
    (r) => attach(r.name, r.mime, r.data, r.durationMs),
    (code) => setError(chatError(language, code, code)),
  );
  const unavailable = () => setError(chatError(language, "files_unavailable", ""));

  const take = async (f: File) => {
    if (!filesEnabled) return unavailable();
    const check = checkFile(f.name, f.size);
    if ("problem" in check) return setError(chatError(language, check.problem, ""));
    try {
      attach(f.name, check.mime, await f.arrayBuffer());
    } catch {
      setError(t("Could not read that file.", "No se pudo leer ese archivo."));
    }
  };

  const paste = (e: ClipboardEvent) => {
    const f = e.clipboardData.files[0];
    if (!f) return;
    e.preventDefault();
    void take(f);
  };

  const write = (value: string) => {
    setText(value);
    drafts.set(target.key, value);
    if (value.trim() && Date.now() - lastTyping.current > TYPING_EVERY_MS) {
      lastTyping.current = Date.now();
      // Only a hint for the friend: a failure changes nothing for the player.
      void target.typing().catch(() => undefined);
    }
  };

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const body = text.trim();
    if (sending || (!body && !file)) return;
    setError(null);
    const replyId = replyTo?.id ?? null;
    if (file) {
      onUpload({ ...target.upload, name: file.name, mime: file.mime, caption: body || null, replyTo: replyId, durationMs: file.durationMs ?? null }, new Uint8Array(file.data));
      setFile(null);
      write("");
      onCancelReply();
      return;
    }
    setSending(true);
    try {
      await target.send(body, replyId);
      write("");
      lastTyping.current = 0;
      onCancelReply();
      onSent();
    } catch (x) {
      const err = toAppError(x);
      setError(chatError(language, err.code, err.message));
    } finally {
      setSending(false);
      input.current?.focus();
    }
  };

  return (
    <form className="composer" onSubmit={send}>
      {error && <p className="cfail" role="alert">{error}<button type="button" className="clink" onClick={() => setError(null)}>{t("Close", "Cerrar")}</button></p>}
      {replyTo && (
        <div className="composer-extra">
          <span className="composer-reply">{t("Replying to", "Respondiendo a")} <b>{replyAuthor}</b> <span>{snippet(language, replyTo)}</span></span>
          <button type="button" className="cicon" onClick={onCancelReply} aria-label={t("Cancel reply", "Cancelar respuesta")}><CloseIcon width={15} height={15} /></button>
        </div>
      )}
      {file && (
        <div className="composer-extra" role="group" aria-label={t("File to send", "Archivo para enviar")}>
          {isImage(file.mime) ? <img src={file.url} alt="" /> : isAudio(file.mime) ? <AudioPlayer src={file.url} data={file.data} durationMs={file.durationMs} label={file.name} /> : <FileIcon width={24} height={24} />}
          <span className="cfile-text"><strong>{file.name}</strong><span>{formatSize(file.data.byteLength)}</span></span>
          <button type="button" className="cicon" onClick={() => setFile(null)} aria-label={t("Remove file", "Quitar archivo")}><CloseIcon width={15} height={15} /></button>
        </div>
      )}
      {recorder.seconds !== null ? (
        <div className="composer-bar composer-rec" role="group" aria-label={t("Recording", "Grabando")}>
          <i aria-hidden="true" />
          <span role="timer">{t("Recording", "Grabando")} {formatDuration(recorder.seconds)}</span>
          <button type="button" className="clink" onClick={recorder.cancel}>{t("Cancel", "Cancelar")}</button>
          <button type="button" className="composer-send" onClick={recorder.stop} aria-label={t("Stop and listen", "Detener y escuchar")}><StopIcon /></button>
        </div>
      ) : (
        <div className="composer-bar">
          <input ref={picker} type="file" accept={ACCEPT} hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void take(f); }} />
          <button type="button" className="cicon" data-off={!filesEnabled || undefined} onClick={() => (filesEnabled ? picker.current?.click() : unavailable())} aria-label={t("Attach a file", "Adjuntar un archivo")}><ClipIcon /></button>
          <textarea
            ref={input}
            rows={1}
            value={text}
            maxLength={MAX_TEXT}
            onChange={(e) => write(e.target.value)}
            onPaste={paste}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) void send(e);
            }}
            placeholder={target.placeholder}
            aria-label={t("Message", "Mensaje")}
          />
          {text.length > MAX_TEXT - 80 && <span className="composer-count">{MAX_TEXT - text.length}</span>}
          <span className="composer-pop">
            <button type="button" className="cicon" onClick={() => setPicking((p) => !p)} aria-expanded={picking} aria-label={t("Emojis", "Emojis")}><SmileIcon /></button>
            {picking && <EmojiPicker onClose={() => setPicking(false)} onPick={(e) => { setPicking(false); write((text + e).slice(0, MAX_TEXT)); input.current?.focus(); }} />}
          </span>
          <button type="button" className="cicon" data-off={!filesEnabled || undefined} onClick={() => (filesEnabled ? void recorder.start() : unavailable())} aria-label={t("Record audio", "Grabar audio")}><MicIcon /></button>
          <button type="submit" className="composer-send" disabled={sending || (!text.trim() && !file)} aria-label={t("Send", "Enviar")}><SendIcon /></button>
        </div>
      )}
    </form>
  );
}
