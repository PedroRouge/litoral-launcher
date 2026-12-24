import { lazy, Suspense } from "react";
import { useCall } from "../../hooks/useCall";
import { useLauncher } from "../../hooks/useLauncher";
import { activityText } from "../../lib/activity";
import { MAX_PEOPLE } from "../../lib/call";
import { findSkin } from "../../lib/friendSkin";
import { ipc } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import { Button } from "../glass/Glass";
import { PhoneIcon } from "../glass/Icons";
import { SkinHead } from "../glass/Sidebar";
import { Thread } from "./Thread";
import { useConversation } from "./useConversation";
import { useServerState } from "../../hooks/useServer";
import { featureOn } from "../../lib/server";

// The call screen is only loaded when there is a call to show.
const CallStage = lazy(() => import("../call/CallStage").then((m) => ({ default: m.CallStage })));

function CallButton({ peer, online }: { peer: string; online: boolean }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { call, stage, dial, setStage } = useCall();
  const voiceOn = featureOn(useServerState().status, "voice");
  if (call.members.some((m) => m.username === peer) || call.from === peer) {
    if (stage) return null;
    return <Button className="conv-call" onClick={() => setStage(true)}><PhoneIcon width={16} height={16} />{t("Open call", "Ver llamada")}</Button>;
  }
  if (call.phase === "incoming") return null;
  if (!voiceOn) return <Button className="conv-call" disabled title={t("Calls are turned off for now", "Las llamadas están apagadas por ahora")}><PhoneIcon width={16} height={16} />{t("Calls off", "Llamadas apagadas")}</Button>;
  return (
    <Button className="conv-call" disabled={!online || call.busy || call.members.length >= MAX_PEOPLE - 1} title={online ? undefined : t(`${peer} is offline`, `${peer} está desconectado`)} onClick={() => { setStage(true); dial(peer); }}>
      <PhoneIcon width={16} height={16} />
      {call.phase === "idle" ? t("Call", "Llamar") : t("Add to call", "Sumar a la llamada")}
    </Button>
  );
}

export function ConversationPane({ peer }: { peer: string }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { friends, litoral, litoralSkin } = useLauncher();
  const chat = useConversation(peer, (after) => ipc.chatConversation(peer, after), false);
  const { call, stage } = useCall();
  const inStage = stage && call.phase !== "idle";
  const friend = friends?.friends.find((f) => f.username === peer);
  const me = litoral?.name ?? t("Me", "Yo");

  const status = !friend ? "" : !friend.online ? t("Offline", "Desconectado") : (friend.activity && activityText(friend.activity, language)) ?? (friend.status === "away" ? t("Away", "Ausente") : t("Online", "En línea"));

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

      <Thread
        conversation={chat}
        target={{
          key: peer,
          placeholder: t(`Message ${peer}`, `Mensaje para ${peer}`),
          send: (text, replyTo, clientId, retry) => ipc.chatSend(peer, text, replyTo, clientId, retry),
          typing: () => ipc.chatTyping(peer),
          upload: { to: peer },
        }}
        typingText={chat.typing ? t(`${peer} is typing…`, `${peer} está escribiendo…`) : null}
        authorOf={(m) => (m.mine ? me : peer)}
        skinOf={(m) => (m.mine ? litoralSkin : findSkin(friends, peer))}
        react={(id, emoji, on) => ipc.chatReact(peer, id, emoji, on)}
        empty={
          <>
            <SkinHead name={peer} size={72} skin={findSkin(friends, peer)} />
            <h2>{t("No messages yet", "Todavía no hay mensajes")}</h2>
            <p>{t(`Say hi to ${peer}. Messages and files are kept for 30 days.`, `Saludá a ${peer}. Los mensajes y archivos se guardan 30 días.`)}</p>
          </>
        }
        hidden={inStage}
      />
    </section>
  );
}
