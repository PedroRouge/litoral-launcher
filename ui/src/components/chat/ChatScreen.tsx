import { useCallback, useEffect, useRef } from "react";
import { useCall } from "../../hooks/useCall";
import { useLauncher } from "../../hooks/useLauncher";
import { activityText } from "../../lib/activity";
import { sortPeers } from "../../lib/chat";
import { tx, useLanguage } from "../../lib/language";
import { clearAttachments } from "./attachmentStore";
import { BackIcon, CommunityIcon } from "../glass/Icons";
import { SkinHead } from "../glass/Sidebar";
import { ConversationPane } from "./ConversationPane";
import "./chat.css";

/** The chat takes the whole window: friends on the left, the conversation on the right. */
export function ChatScreen() {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { friends, chatPeer, openChat, setView, unreadBy } = useLauncher();
  const { setStage } = useCall();
  const list = sortPeers(friends?.friends ?? [], unreadBy);

  useEffect(() => clearAttachments, []);

  // Leaving unmounts the chat: hand the focus back to the button that opened it.
  const origin = useRef(chatPeer);
  const leave = useCallback(() => {
    setView("friends");
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-chat="${CSS.escape(origin.current ?? "")}"]`)?.focus());
  }, [setView]);

  // Escape goes back, unless it is closing a picker, a dialog or a recording.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector('[role="dialog"], [data-pop], .composer-rec')) leave();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [leave]);

  return (
    <main className="chat" id="main">
      <aside className="chat-rail">
        <button type="button" className="chat-back" onClick={leave}>
          <BackIcon width={17} height={17} />
          <span>{t("Back", "Volver")}</span>
        </button>
        <nav aria-label={t("Conversations", "Conversaciones")}>
          {friends === null && <p className="chat-rail-note">{t("Loading…", "Cargando…")}</p>}
          {friends !== null && list.length === 0 && <p className="chat-rail-note">{t("No friends yet. Add one from Friends.", "Todavía no tenés amigos. Agregá uno desde Amigos.")}</p>}
          {list.map((f) => (
            <button key={f.username} type="button" className="peer" data-on={f.username === chatPeer} data-off={!f.online} aria-current={f.username === chatPeer ? "page" : undefined} onClick={() => { setStage(false); openChat(f.username); }}>
              <span className="peer-face">
                <SkinHead name={f.username} size={34} skin={f.skin} />
                <i data-s={!f.online ? "offline" : f.status === "away" ? "away" : "online"} aria-hidden="true" />
              </span>
              <span className="peer-text">
                <strong>{f.username}</strong>
                <span>{f.online ? (f.activity && activityText(f.activity, language)) ?? (f.status === "away" ? t("Away", "Ausente") : t("Online", "En línea")) : t("Offline", "Desconectado")}</span>
              </span>
              {!!unreadBy[f.username] && <b className="peer-unread" aria-label={t(`${unreadBy[f.username]} unread`, `${unreadBy[f.username]} sin leer`)}>{unreadBy[f.username]}</b>}
            </button>
          ))}
        </nav>
        {/* Communities (and their voice channels) are one click away, without going back first. */}
        <button type="button" className="chat-back" aria-label={t("Communities", "Comunidades")} onClick={() => setView("communities")}>
          <CommunityIcon width={16} height={16} />
          <span>{t("Communities", "Comunidades")}</span>
        </button>
      </aside>
      {chatPeer ? (
        <ConversationPane key={chatPeer} peer={chatPeer} />
      ) : (
        <div className="conv-blank"><p>{t("Choose a friend to start chatting.", "Elegí un amigo para chatear.")}</p></div>
      )}
    </main>
  );
}
