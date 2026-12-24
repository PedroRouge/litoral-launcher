import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { formatSize, reactionsByMessage, toRows } from "../../lib/chat";
import { chatError } from "../../lib/chatText";
import { toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { ChatMessage, ChatUpload } from "../../lib/types";
import { Button } from "../glass/Glass";
import { Composer } from "./Composer";
import type { ChatTarget } from "./Composer";
import { MessageItem } from "./MessageItem";
import type { Conversation } from "./useConversation";
import type { Upload, useUploads } from "./useUploads";

function dayLabel(language: "en" | "es", seconds: number): string {
  const d = new Date(seconds * 1000);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return tx(language, "Today", "Hoy");
  today.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return tx(language, "Yesterday", "Ayer");
  return d.toLocaleDateString(language, { day: "numeric", month: "long" });
}

interface Props {
  conversation: Conversation;
  target: ChatTarget;
  /** "… is typing", or null when nobody is. */
  typingText: string | null;
  authorOf: (m: ChatMessage) => string;
  skinOf: (m: ChatMessage) => string | null | undefined;
  react: (messageId: number, emoji: string, on: boolean) => Promise<unknown>;
  /** Shown when there are no messages yet. */
  empty: ReactNode;
  /** The files of this conversation that are on their way. */
  pending: Upload[];
  uploads: ReturnType<typeof useUploads>;
  /** The call screen takes the place of the messages. */
  hidden?: boolean;
}

/** Messages, files on their way and the composer: the same for a friend and for a channel. */
export function Thread({ conversation: chat, target, typingText, authorOf, skinOf, react, empty, pending, uploads, hidden }: Props) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { notify, refreshUnread } = useLauncher();
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [below, setBelow] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const rows = useMemo(() => toRows(chat.messages), [chat.messages]);
  const byId = useMemo(() => new Map(chat.messages.map((m) => [m.id, m])), [chat.messages]);
  const chips = useMemo(() => reactionsByMessage(chat.reactions), [chat.reactions]);

  const toBottom = () => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
    stick.current = true;
    setBelow(false);
  };
  // The composer grows (reply, file preview): a reader at the bottom stays there.
  useEffect(() => {
    const el = log.current;
    if (!el) return;
    const ro = new ResizeObserver(() => stick.current && toBottom());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (stick.current) toBottom();
    else if (chat.messages.length) setBelow(true);
  }, [chat.messages.length]);
  useLayoutEffect(() => { if (stick.current) toBottom(); }, [typingText, pending.length, pending.filter((u) => u.error).length, chat.reactions.length]);

  // The badges clear as soon as the conversation is read.
  useEffect(() => { if (chat.loaded) refreshUnread(); }, [chat.loaded, refreshUnread]);

  const toggle = async (m: ChatMessage, emoji: string, on: boolean) => {
    chat.setReaction(m.id, emoji, on);
    try {
      await react(m.id, emoji, on);
    } catch (e) {
      chat.setReaction(m.id, emoji, !on);
      const err = toAppError(e);
      notify(chatError(language, err.code, err.message), "err");
    }
  };

  const jump = (id: number) => {
    const el = document.getElementById(`msg-${id}`);
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    el.animate([{ background: "rgba(212, 255, 0, 0.18)" }, { background: "transparent" }], { duration: 1400, easing: "ease-out" });
  };

  return (
    <>
      <div
        className="conv-log"
        hidden={hidden}
        ref={log}
        role="log"
        aria-live="polite"
        aria-busy={!chat.loaded && !chat.error}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          if (stick.current) setBelow(false);
        }}
        // Images grow after they load.
        onLoadCapture={() => stick.current && toBottom()}
      >
        {!chat.loaded && !chat.error && <div className="conv-skeleton" aria-label={t("Loading messages", "Cargando mensajes")}><i /><i /><i /></div>}
        {!chat.loaded && chat.error && (
          <div className="conv-blank" role="alert">
            <h2>{t("The chat did not load", "No se pudo cargar el chat")}</h2>
            <p>{chatError(language, chat.error.code, chat.error.message)}</p>
            <Button variant="primary" onClick={chat.refresh}>{t("Try again", "Reintentar")}</Button>
          </div>
        )}
        {chat.loaded && rows.length === 0 && pending.length === 0 && <div className="conv-blank">{empty}</div>}
        {rows.map((row) => {
          const quoted = row.message.replyTo != null ? byId.get(row.message.replyTo) : undefined;
          return (
            <div key={row.message.id}>
              {row.newDay && <p className="conv-day"><span>{dayLabel(language, row.message.createdAt)}</span></p>}
              <MessageItem
                row={row}
                author={authorOf(row.message)}
                skin={skinOf(row.message)}
                quoted={quoted}
                quotedAuthor={quoted ? authorOf(quoted) : ""}
                chips={chips.get(row.message.id) ?? []}
                onReply={setReplyTo}
                onReact={(m, e, on) => void toggle(m, e, on)}
                onJump={jump}
              />
            </div>
          );
        })}
        {pending.map((u) => (
          <div className="conv-upload" key={u.key} data-error={u.error !== null}>
            <span className="cfile-text">
              <strong>{u.file.name}</strong>
              <span role={u.error ? "alert" : undefined}>{u.error ?? (u.sent >= u.total ? t("Processing…", "Procesando…") : `${formatSize(u.sent)} / ${formatSize(u.total)}`)}</span>
            </span>
            {u.error ? (
              <>
                <button type="button" className="clink" onClick={() => uploads.retry(u)}>{t("Try again", "Reintentar")}</button>
                <button type="button" className="clink" onClick={() => uploads.discard(u.key)}>{t("Discard", "Descartar")}</button>
              </>
            ) : (
              <progress max={u.total} value={u.sent} aria-label={t(`Sending ${u.file.name}`, `Enviando ${u.file.name}`)} />
            )}
          </div>
        ))}
      </div>

      <div className="conv-foot" hidden={hidden}>
        {below && <button type="button" className="conv-jump" onClick={toBottom}>{t("Go to new messages", "Ir a los mensajes nuevos")}</button>}
        <p className="conv-typing" role="status">{typingText ? <><i aria-hidden="true"><b /><b /><b /></i>{typingText}</> : chat.loaded && chat.error ? chatError(language, chat.error.code, chat.error.message) : null}</p>
        <Composer
          target={target}
          filesEnabled={chat.files}
          replyTo={replyTo}
          replyAuthor={replyTo ? authorOf(replyTo) : ""}
          onCancelReply={() => setReplyTo(null)}
          onSent={() => { stick.current = true; chat.refresh(); }}
          onUpload={(file: ChatUpload, bytes) => { stick.current = true; uploads.start(file, bytes); }}
        />
      </div>
    </>
  );
}
