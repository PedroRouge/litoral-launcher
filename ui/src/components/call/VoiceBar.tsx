/** The voice channel I am in, on every screen: where, who and the controls. */
import { useCall } from "../../hooks/useCall";
import { useLauncher } from "../../hooks/useLauncher";
import { ME } from "../../lib/callAudio";
import { failText, peerStatus } from "../../lib/callText";
import { findSkin } from "../../lib/friendSkin";
import { tx, useLanguage } from "../../lib/language";
import { SkinHead } from "../glass/Sidebar";
import { CallControls } from "./CallControls";
import { Elapsed } from "./Elapsed";
import "./call.css";

export function VoiceBar() {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { voice, room, talking, retry } = useCall();
  const { litoral, litoralSkin, friends, setView } = useLauncher();
  if (voice.phase === "idle" || !room) return null;
  const failed = voice.members.find((m) => m.state === "failed");
  const connecting = voice.members.some((m) => m.state === "connecting");
  const people = [
    { key: ME, name: litoral?.name ?? "", skin: litoralSkin, status: "" },
    ...voice.members.map((m) => ({ key: m.username, name: m.username, skin: findSkin(friends, m.username), status: peerStatus(language, m) })),
  ];
  const open = () => {
    window.localStorage.setItem("litoral.community", JSON.stringify({ community: room.communityId, channel: null }));
    setView("communities");
  };

  return (
    <div className="cbar vbar">
      <div className="cbar-row">
        <button type="button" className="vbar-where" onClick={open} title={t("Open the community", "Abrir la comunidad")}>
          <span className="cchip-text">
            <strong>{room.channelName}</strong>
            <small role="status">{connecting ? t("Connecting…", "Conectando…") : <>{room.communityName} <Elapsed since={voice.since} /></>}</small>
          </span>
        </button>
        <ul className="vbar-people">
          {people.map((p) => (
            <li key={p.key} className="cchip" data-talking={talking.has(p.key) || undefined} title={p.name}>
              <span className="cchip-head"><SkinHead name={p.name} size={24} skin={p.skin} /></span>
              <span className="sr-only">{`${p.name} ${p.status}${talking.has(p.key) ? t(", talking", ", hablando") : ""}`}</span>
            </li>
          ))}
        </ul>
        <CallControls small room />
      </div>
      {failed?.reason && <p className="call-fail" role="alert">{failText(language, failed.username, failed.reason)} <button type="button" className="clink" onClick={() => retry(failed.username)}>{t("Try again", "Reintentar")}</button></p>}
    </div>
  );
}
