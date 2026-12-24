import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useCall } from "../../hooks/useCall";
import { useLauncher } from "../../hooks/useLauncher";
import { MAX_PEOPLE } from "../../lib/call";
import { formatSize, reactionsByMessage, toRows } from "../../lib/chat";
import { chatError } from "../../lib/chatText";
import { findSkin } from "../../lib/friendSkin";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { ChatMessage } from "../../lib/types";
import { Button } from "../glass/Glass";
import { PhoneIcon } from "../glass/Icons";
import { SkinHead } from "../glass/Sidebar";
import { Composer } from "./Composer";
import { MessageItem } from "./MessageItem";
import { useConversation } from "./useConversation";
import type { useUploads } from "./useUploads";

// The call screen is only loaded when there is a call to show.
const CallStage = lazy(() => import("../call/CallStage").then((m) => ({ default: m.CallStage })));

function dayLabel(language: "en" | "es", seconds: number): string {
  const d = new Date(seconds * 1000);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return tx(language, "Today", "Hoy");
  today.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return tx(language, "Yesterday", "Ayer");
  return d.toLocaleDateString(language, { day: "numeric", month: "long" });
}

function CallButton({ peer, online }: { peer: string; online: boolean }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { call, stage, dial, setStage } = useCall();
  if (call.members.some((m) => m.username === peer) || call.from === peer) {
    if (stage) return null;
    return <Button className="conv-call" onClick={() => setStage(true)}><PhoneIcon width={16} height={16} />{t("Open call", "Ver llamada")}</Button>;
  }
  if (call.phase === "incoming") return null;
  return (
    <Button className="conv-call" disabled={!online || call.busy || call.members.length >= MAX_PEOPLE - 1} title={online ? undefined : t(`${peer} is offline`, `${peer} está desconectado`)} onClick={() => { setStage(true); dial(peer); }}>
      <PhoneIcon width={16} height={16} />
      {call.phase === "idle" ? t("Call", "Llamar") : t("Add to call", "Sumar a la llamada")}
    </Button>
  );
}

export function ConversationPane({ peer, uploads, sentTick }: { peer: string; uploads: ReturnType<typeof useUploads>; sentTick: number }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { friends, litoral, litoralSkin, notify, refreshUnread } = useLauncher();
  const chat = useConversation(peer);
  const { call, stage } = useCall();
  const inStage = stage && call.phase !== "idle";
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [below, setBelow] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const friend = friends?.friends.find((f) => f.username === peer);
  const me = litoral?.name ?? t("Me", "Yo");
  const mine = uploads.uploads.filter((u) => u.file.to === peer);

  const rows = useMemo(() => toRows(chat.messages), [chat.messages]);
  const byId = useMemo(() => new Map(chat.messages.map((m) => [m.id, m])), [chat.messages]);
  const chips = useMemo(() => reactionsByMessage(chat.reactions), [chat.reactions]);
  const author = (m: ChatMessage) => (m.mine ? me : peer);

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
  useLayoutEffect(() => { if (stick.current) toBottom(); }, [chat.typing, mine.length, mine.filter((u) => u.error).length, chat.reactions.length]);

  // The badges clear as soon as the conversation is read, and a finished upload shows at once.
  useEffect(() => { if (chat.loaded) refreshUnread(); }, [chat.loaded, refreshUnread]);
  useEffect(() => { if (sentTick) chat.refresh(); }, [sentTick, chat.refresh]);

  const react = async (m: ChatMessage, emoji: string, on: boolean) => {
    chat.setReaction(m.id, emoji, on);
    try {
      await ipc.chatReact(peer, m.id, emoji, on);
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

  const status = !friend ? "" : !friend.online ? t("Offline", "Desconectado") : friend.activity ?? (friend.status === "away" ? t("Away", "Ausente") : t("Online", "En línea"));

  return (
    <section className="conv" aria-label={t(`Chat with ${peer}`, `Chat con ${peer}`)}>
      <header className="conv-head">
        <SkinHead name={peer} size={40} skin={findSkin(friends, peer)} />
        <div>
          <h1>{peer}</h1>
          <p data-online={friend?.online}>{status}</p>
        </div>
        <CallButton peer={peer} online={!!friend?.online} />
      </header>

      {inStage && <Suspense><CallStage /></Suspense>}

      <div
        className="conv-log"
        hidden={inStage}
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
        {chat.loaded && rows.length === 0 && mine.length === 0 && (
          <div className="conv-blank">
            <SkinHead name={peer} size={72} skin={findSkin(friends, peer)} />
            <h2>{t("No messages yet", "Todavía no hay mensajes")}</h2>
            <p>{t(`Say hi to ${peer}. Messages and files are kept for 30 days.`, `Saludá a ${peer}. Los mensajes y archivos se guardan 30 días.`)}</p>
          </div>
        )}
        {rows.map((row) => {
          const quoted = row.message.replyTo != null ? byId.get(row.message.replyTo) : undefined;
          return (
            <div key={row.message.id}>
              {row.newDay && <p className="conv-day"><span>{dayLabel(language, row.message.createdAt)}</span></p>}
              <MessageItem
                row={row}
                author={author(row.message)}
                skin={row.message.mine ? litoralSkin : findSkin(friends, peer)}
                quoted={quoted}
                quotedAuthor={quoted ? author(quoted) : ""}
                chips={chips.get(row.message.id) ?? []}
                onReply={setReplyTo}
                onReact={(m, e, on) => void react(m, e, on)}
                onJump={jump}
              />
            </div>
          );
        })}
        {mine.map((u) => (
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

      <div className="conv-foot" hidden={inStage}>
        {below && <button type="button" className="conv-jump" onClick={toBottom}>{t("Go to new messages", "Ir a los mensajes nuevos")}</button>}
        <p className="conv-typing" role="status">{chat.typing ? <><i aria-hidden="true"><b /><b /><b /></i>{t(`${peer} is typing…`, `${peer} está escribiendo…`)}</> : chat.loaded && chat.error ? chatError(language, chat.error.code, chat.error.message) : null}</p>
        <Composer
          peer={peer}
          filesEnabled={chat.files}
          replyTo={replyTo}
          replyAuthor={replyTo ? author(replyTo) : ""}
          onCancelReply={() => setReplyTo(null)}
          onSent={() => { stick.current = true; chat.refresh(); }}
          onUpload={(file, bytes) => { stick.current = true; uploads.start(file, bytes); }}
        />
      </div>
    </section>
  );
}
