/** The compact call, visible on every screen while the big one is not. */
import { useCall } from "../../hooks/useCall";
import { useLauncher } from "../../hooks/useLauncher";
import { failText } from "../../lib/callText";
import { tx, useLanguage } from "../../lib/language";
import { MicOffIcon } from "../glass/Icons";
import { SkinHead } from "../glass/Sidebar";
import { CallControls } from "./CallControls";
import { useCallPeople } from "./useCallPeople";
import "./call.css";

export function CallBar() {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { call, stage, setStage, retry } = useCall();
  const { view, openChat } = useLauncher();
  const people = useCallPeople();
  if (call.phase === "idle" || (view === "chat" && stage)) return null;
  const incoming = call.phase === "incoming";
  const failed = call.members.find((m) => m.state === "failed");
  const peer = call.from || call.members[0]?.username;
  const open = () => {
    if (!peer) return;
    openChat(peer);
    setStage(true);
  };

  return (
    <div className="cbar" data-incoming={incoming || undefined}>
      <div className="cbar-row">
        <button type="button" className="cbar-people" onClick={open} title={t("Open the call", "Abrir la llamada")}>
          {people.map((p) => (
            <span key={p.key} className="cchip" data-talking={p.talking || undefined} data-state={p.state}>
              <span className="cchip-head"><SkinHead name={p.name} size={28} skin={p.skin} /></span>
              <span className="cchip-text">
                <strong>{p.me ? t("You", "Vos") : p.name}</strong>
                {incoming ? <small>{t("Is calling you", "Te está llamando")}</small> : p.state !== "connected" && <small>{p.status}</small>}
              </span>
              {p.muted && <MicOffIcon width={14} height={14} />}
              <span className="sr-only">{`${p.status}${p.talking ? t(", talking", ", hablando") : ""}`}</span>
            </span>
          ))}
        </button>
        <CallControls small />
      </div>
      <p className="sr-only" role="status">{incoming ? t(`${call.from} is calling you`, `${call.from} te está llamando`) : ""}</p>
      {failed?.reason && <p className="call-fail" role="alert">{failText(language, failed.username, failed.reason)} <button type="button" className="clink" onClick={() => retry(failed.username)}>{t("Try again", "Reintentar")}</button></p>}
    </div>
  );
}
