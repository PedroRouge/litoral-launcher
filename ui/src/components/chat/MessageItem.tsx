import { useState } from "react";
import type { MouseEvent } from "react";
import type { ReactionChip, Row } from "../../lib/chat";
import { chatError } from "../../lib/chatText";
import { toAppError } from "../../lib/ipc";
import { isFinalError, outbox } from "../../lib/outbox";
import type { OutMessage, ReactionOp } from "../../lib/outbox";
import { tx, useLanguage } from "../../lib/language";
import type { ChatMessage } from "../../lib/types";
import { ReplyIcon, SmileIcon } from "../glass/Icons";
import { SkinHead } from "../glass/Sidebar";
import { Attachment } from "./Attachment";
import { EmojiPicker } from "./EmojiPicker";
import { SharedInviteCard } from "../shared/SharedInviteCard";
import { InstanceCard } from "./InstanceCard";

const QUICK = ["👍", "❤️", "😂"];

export function snippet(language: "en" | "es", m: ChatMessage): string {
  if (m.kind === "instance") return tx(language, `Instance ${m.instance?.name ?? ""}`, `Instancia ${m.instance?.name ?? ""}`);
  if (m.kind === "file") return m.caption || (m.attachment?.name ?? tx(language, "File", "Archivo"));
  return m.text ?? "";
}

interface Props {
  row: Row;
  author: string;
  skin?: string | null;
  quoted?: ChatMessage;
  quotedAuthor: string;
  chips: ReactionChip[];
  onReply: (m: ChatMessage) => void;
  onReact: (m: ChatMessage, emoji: string, on: boolean) => void;
  onJump: (id: number) => void;
  /** Set while the server does not have this message yet. */
  sending?: OutMessage;
  /** Reactions of mine on their way or refused. */
  ops: ReactionOp[];
}

export function MessageItem({ row, author, skin, quoted, quotedAuthor, chips, onReply, onReact, onJump, sending, ops }: Props) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [picking, setPicking] = useState(false);
  const m = row.message;
  const at = new Date(m.createdAt * 1000);
  const time = at.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" });
  const reason = (error: unknown) => {
    const e = toAppError(error);
    return chatError(language, e.code, e.message);
  };
  const percent = sending?.file ? Math.min(99, Math.round((sending.progress / Math.max(1, sending.file.bytes.length)) * 100)) : null;
  // The button goes away with its notice: typing carries on instead of the focus falling to the page.
  const thenType = (e: MouseEvent<HTMLElement>, action: () => void) => {
    const box = e.currentTarget.closest(".conv")?.querySelector<HTMLTextAreaElement>(".composer textarea");
    action();
    box?.focus();
  };
  const toggle = (emoji: string) => onReact(m, emoji, !chips.some((c) => c.emoji === emoji && c.mine));

  return (
    <article className="cmsg" id={`msg-${m.id}`} data-head={row.head} data-picking={picking || undefined} data-state={sending && sending.status !== "sent" ? sending.status : undefined} aria-label={`${author}, ${time}`}>
      <div className="cmsg-face">{row.head ? <SkinHead name={author} size={36} skin={skin} /> : <time>{time}</time>}</div>
      <div className="cmsg-body">
        {m.replyTo != null && (
          <button type="button" className="cmsg-quote" onClick={() => onJump(m.replyTo!)} disabled={!quoted}>
            <ReplyIcon width={13} height={13} />
            {quoted ? <><b>{quotedAuthor}</b><span>{snippet(language, quoted)}</span></> : <span>{t("Earlier message", "Mensaje anterior")}</span>}
          </button>
        )}
        {row.head && (
          <header>
            <strong data-mine={m.mine}>{author}</strong>
            <time dateTime={at.toISOString()}>{time}</time>
          </header>
        )}
        {m.server ? (
          <SharedInviteCard invite={m.server} mine={m.mine} />
        ) : m.kind === "instance" && m.instance ? (
          <InstanceCard recipe={m.instance} mine={m.mine} />
        ) : m.kind === "file" && m.attachment ? (
          <>
            {m.caption && <p>{m.caption}</p>}
            <Attachment a={m.attachment} />
          </>
        ) : (
          <p>{m.text}</p>
        )}
        {chips.length > 0 && (
          <div className="creacts">
            {chips.map((c) => (
              <button key={c.emoji} type="button" data-mine={c.mine} aria-pressed={c.mine} data-sending={ops.some((o) => o.emoji === c.emoji && o.status === "sending") || undefined} aria-label={c.count === 1 ? t(`${c.emoji}, 1 reaction`, `${c.emoji}, 1 reacción`) : t(`${c.emoji}, ${c.count} reactions`, `${c.emoji}, ${c.count} reacciones`)} onClick={() => onReact(m, c.emoji, !c.mine)}>
                {c.emoji} <span>{c.count}</span>
              </button>
            ))}
          </div>
        )}
        {sending?.status === "failed" && (
          <p className="cfail" role="alert">
            <span>{t("Not sent.", "No se envió.")} {reason(sending.error)}</span>
            <span className="cfail-actions">
              {!isFinalError(sending.error) && <button type="button" className="clink" onClick={(e) => thenType(e, () => outbox.retry(sending.clientId))}>{t("Try again", "Reintentar")}</button>}
              <button type="button" className="clink" onClick={(e) => thenType(e, () => outbox.discard(sending.clientId))}>{t("Discard", "Descartar")}</button>
            </span>
          </p>
        )}
        {ops.filter((o) => o.status === "failed").map((o) => (
          <p className="cfail" role="alert" key={o.opId}>
            <span>{t(`Reaction ${o.emoji} not saved.`, `No se guardó la reacción ${o.emoji}.`)} {reason(o.error)}</span>
            <span className="cfail-actions">
              <button type="button" className="clink" onClick={(e) => thenType(e, () => outbox.retryReaction(o.opId))}>{t("Try again", "Reintentar")}</button>
              <button type="button" className="clink" onClick={(e) => thenType(e, () => outbox.dropReaction(o.opId))}>{t("Discard", "Descartar")}</button>
            </span>
          </p>
        ))}
      </div>
      {sending?.status === "sending" && (
        <span className="cmsg-sending" role="status">
          <i aria-hidden="true" />
          {t("Sending…", "Enviando…")}{percent !== null && ` ${percent}%`}
        </span>
      )}
      {!sending && <div className="cmsg-actions" role="toolbar" aria-label={t("Message actions", "Acciones del mensaje")}>
        {QUICK.map((e) => (
          <button key={e} type="button" onClick={() => toggle(e)} aria-label={t(`React ${e}`, `Reaccionar ${e}`)}>{e}</button>
        ))}
        <button type="button" onClick={() => setPicking((p) => !p)} aria-expanded={picking} aria-label={t("More reactions", "Más reacciones")}><SmileIcon width={16} height={16} /></button>
        <button type="button" onClick={() => onReply(m)} aria-label={t("Reply", "Responder")}><ReplyIcon width={16} height={16} /></button>
        {picking && <EmojiPicker onClose={() => setPicking(false)} onPick={(e) => { setPicking(false); toggle(e); }} />}
      </div>}
    </article>
  );
}
