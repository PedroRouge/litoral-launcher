/** The call screen inside the chat: a tile per person with their head, and the controls below. */
import { useCall } from "../../hooks/useCall";
import { failText } from "../../lib/callText";
import { tx, useLanguage } from "../../lib/language";
import { HeadphonesOffIcon, MicOffIcon } from "../glass/Icons";
import { SkinHead } from "../glass/Sidebar";
import { CallControls } from "./CallControls";
import { useCallPeople } from "./useCallPeople";
import "./call.css";

/** Flat block colours (stone, moss, clay, deep water), picked by name so a friend keeps theirs. */
const TONES = 4;
const tone = (name: string) => [...name.toLowerCase()].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % TONES;

export function CallStage() {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { call, setStage, retry } = useCall();
  const people = useCallPeople();
  const two = people.length <= 2;
  const failed = call.members.find((m) => m.state === "failed");

  return (
    <section className="cstage" aria-label={t("Voice call", "Llamada de voz")}>
      <ul className="ctiles" data-count={people.length}>
        {people.map((p) => (
          <li key={p.key} className="ctile" data-tone={tone(p.name)} data-talking={p.talking || undefined} data-state={p.state}>
            <span className="ctile-head">
              <SkinHead name={p.name} size={two ? 112 : 72} skin={p.skin} />
            </span>
            {p.state !== "connected" && <span className="ctile-status">{call.phase === "incoming" ? t("Is calling you", "Te está llamando") : p.status}</span>}
            {p.state === "failed" && (
              <button type="button" className="cbtn cbtn-text ctile-retry" aria-label={t(`Try again with ${p.name}`, `Reintentar con ${p.name}`)} onClick={() => retry(p.name)}>{t("Try again", "Reintentar")}</button>
            )}
            <span className="ctile-name">
              {p.me ? t("You", "Vos") : p.name}
              <span className="sr-only">{`: ${p.status}${p.talking ? t(", talking", ", hablando") : ""}`}</span>
            </span>
            {(p.muted || p.deafened) && (
              <span className="ctile-flags" aria-hidden="true">
                <MicOffIcon width={15} height={15} />
                {p.deafened && <HeadphonesOffIcon width={15} height={15} />}
              </span>
            )}
          </li>
        ))}
      </ul>
      {failed?.reason && <p className="call-fail" role="alert">{failText(language, failed.username, failed.reason)}</p>}
      <div className="cstage-foot">
        <CallControls>
          <button type="button" className="cbtn cbtn-text" onClick={() => setStage(false)}>{t("Show chat", "Ver chat")}</button>
        </CallControls>
      </div>
    </section>
  );
}
