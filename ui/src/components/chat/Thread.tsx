import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { useServerState } from "../../hooks/useServer";
import { featureOn } from "../../lib/server";
import { reactionsByMessage, toRows } from "../../lib/chat";
import { chatError } from "../../lib/chatText";
import { ipc } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import { applyReactions, asMessage, isShown, outbox } from "../../lib/outbox";
import type { Deliver, OutFile } from "../../lib/outbox";
import type { ChatMessage } from "../../lib/types";
import { primeAttachment } from "./attachmentStore";
import { Button } from "../glass/Glass";
import { Composer } from "./Composer";
import type { ChatTarget } from "./Composer";
import { MessageItem } from "./MessageItem";
import type { Conversation } from "./useConversation";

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
  /** The call screen takes the place of the messages. */
  hidden?: boolean;
}

/** Messages, files on their way and the composer: the same for a friend and for a channel. */
export function Thread({ conversation: chat, target, typingText, authorOf, skinOf, react, empty, hidden }: Props) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { litoral, refreshUnread } = useLauncher();
  const uploadsOn = featureOn(useServerState().status, "uploads");
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [below, setBelow] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  // Kept apart per account, so nothing written by one shows up for another.
  const key = `${litoral?.name ?? ""} ${target.key}`;
  const out = useSyncExternalStore(outbox.subscribe, outbox.snapshot);
  const mine = useMemo(() => out.messages.filter((m) => m.conversation === key), [out.messages, key]);
  const ops = useMemo(() => out.reactions.filter((r) => r.conversation === key), [out.reactions, key]);

  const { messages, byClient } = useMemo(() => {
    const byClient = new Map(mine.map((m) => [m.clientId, m]));
    for (const s of chat.messages) {
      const sent = s.clientId ? byClient.get(s.clientId) : undefined;
      // The real attachment takes over the bytes already here, so the picture does not blink.
      if (sent?.file && s.attachment) primeAttachment(s.attachment.id, sent.file.bytes, sent.file.mime);
    }
    const waiting = mine.filter((m) => !isShown(m, chat.messages));
    waiting.forEach((m) => m.file && primeAttachment(m.tempId, m.file.bytes, m.file.mime));
    return { messages: [...chat.messages, ...waiting.map((m) => asMessage(m, target.from))], byClient };
  }, [chat.messages, mine, target.from]);

  const rows = useMemo(() => toRows(messages), [messages]);
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const chips = useMemo(() => reactionsByMessage(applyReactions(chat.reactions, ops)), [chat.reactions, ops]);
  const failed = mine.filter((m) => m.status === "failed").length;
  const delivered = mine.filter((m) => m.status === "sent").length;

  useEffect(() => outbox.settle(key, chat.messages), [key, chat.messages, mine]);
  useEffect(() => outbox.settleReactions(key, chat.polledAt), [key, chat.polledAt]);
  // Something arrived: ask now, so it gets its place and its real id.
  useEffect(() => { if (delivered) chat.refresh(); }, [delivered, chat.refresh]);

  const post = (text: string, replyTo: number | null, file: OutFile | null) => {
    stick.current = true;
    const { send, upload } = target;
    const deliver: Deliver = (m, { retry, onProgress }) =>
      m.file
        ? ipc.chatUpload(
            { ...upload, name: m.file.name, mime: m.file.mime, caption: m.text || null, replyTo: m.replyTo, durationMs: m.file.durationMs, clientId: m.clientId, retry },
            m.file.bytes,
            onProgress,
          )
        : send(m.text, m.replyTo, m.clientId, retry);
    outbox.post(key, { text, replyTo, file }, deliver);
  };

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
    else if (messages.length) setBelow(true);
  }, [messages.length]);
  useLayoutEffect(() => { if (stick.current) toBottom(); }, [typingText, failed, chat.reactions, ops]);

  // The badges clear as soon as the conversation is read.
  useEffect(() => { if (chat.synced) refreshUnread(); }, [chat.synced, refreshUnread]);

  const toggle = (m: ChatMessage, emoji: string, on: boolean) => outbox.react(key, m.id, emoji, on, () => react(m.id, emoji, on));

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
        {chat.loaded && rows.length === 0 && <div className="conv-blank">{empty}</div>}
        {rows.map((row) => {
          const quoted = row.message.replyTo != null ? byId.get(row.message.replyTo) : undefined;
          const clientId = row.message.clientId;
          return (
            // The same key while sending and once the server has it: the message stays put.
            <div key={clientId ?? row.message.id}>
              {row.newDay && <p className="conv-day"><span>{dayLabel(language, row.message.createdAt)}</span></p>}
              <MessageItem
                row={row}
                author={authorOf(row.message)}
                skin={skinOf(row.message)}
                quoted={quoted}
                quotedAuthor={quoted ? authorOf(quoted) : ""}
                chips={chips.get(row.message.id) ?? []}
                onReply={setReplyTo}
                onReact={toggle}
                sending={row.message.id < 0 && clientId ? byClient.get(clientId) : undefined}
                ops={ops.filter((o) => o.messageId === row.message.id)}
                onJump={jump}
              />
            </div>
          );
        })}
      </div>

      <div className="conv-foot" hidden={hidden}>
        {below && <button type="button" className="conv-jump" onClick={toBottom}>{t("Go to new messages", "Ir a los mensajes nuevos")}</button>}
        <p className="conv-typing" role="status">{typingText ? <><i aria-hidden="true"><b /><b /><b /></i>{typingText}</> : chat.loaded && chat.error ? chatError(language, chat.error.code, chat.error.message) : null}</p>
        <Composer
          target={target}
          filesEnabled={chat.files && uploadsOn}
          replyTo={replyTo}
          replyAuthor={replyTo ? authorOf(replyTo) : ""}
          onCancelReply={() => setReplyTo(null)}
          onPost={post}
        />
      </div>
    </>
  );
}
