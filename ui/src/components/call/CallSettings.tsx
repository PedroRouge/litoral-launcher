/** Microphone, output, push-to-talk and each person's volume. Used in the call and in Settings. */
import { useEffect, useState } from "react";
import { useCall } from "../../hooks/useCall";
import { keyLabel, usableKey } from "../../lib/call";
import { isTauri } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import { Toggle } from "../glass/Glass";
import "./call.css";

export function CallSettings({ people = [] }: { people?: string[] }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { prefs, setPrefs, mics, speakers, refreshDevices, canPickSpeaker, pttError } = useCall();
  const [capture, setCapture] = useState(false);
  const [badKey, setBadKey] = useState(false);
  useEffect(() => refreshDevices(), [refreshDevices]);

  useEffect(() => {
    if (!capture) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.code === "Escape") return setCapture(false);
      if (!usableKey(e.code)) return setBadKey(true);
      setPrefs({ pttKey: e.code });
      setCapture(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [capture, setPrefs]);

  const fallback = t("System default", "Predeterminado del sistema");
  return (
    <div className="cset">
      <label>
        <span>{t("Microphone", "Micrófono")}</span>
        <select className="input" value={prefs.mic} onChange={(e) => setPrefs({ mic: e.target.value })}>
          <option value="">{fallback}</option>
          {mics.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
        </select>
      </label>
      {canPickSpeaker && (
        <label>
          <span>{t("Output", "Salida")}</span>
          <select className="input" value={prefs.speaker} onChange={(e) => setPrefs({ speaker: e.target.value })}>
            <option value="">{fallback}</option>
            {speakers.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
          </select>
        </label>
      )}
      <div className="cset-row">
        <span>{t("Push to talk", "Apretar para hablar")}</span>
        <Toggle label={t("Push to talk", "Apretar para hablar")} checked={prefs.ptt} onChange={(ptt) => setPrefs({ ptt })} />
      </div>
      {prefs.ptt && (
        <div className="cset-ptt">
          <button type="button" className="btn btn-glass" aria-pressed={capture} onClick={() => { setBadKey(false); setCapture(!capture); }}>
            {capture ? t("Press a key…", "Apretá una tecla…") : t(`Key: ${keyLabel(prefs.pttKey)}`, `Tecla: ${keyLabel(prefs.pttKey)}`)}
          </button>
          <small data-err={pttError || badKey || undefined}>
            {badKey && capture
              ? t("That key cannot be used. Try a letter, a number or F1 to F12.", "Esa tecla no sirve. Probá una letra, un número o de F1 a F12.")
              : pttError
                ? t("That key is taken. Choose another one.", "Esa tecla está ocupada. Elegí otra.")
                : isTauri()
                  ? t("Works while you play. During the call the game does not receive that key, and mouse buttons cannot be used.", "Funciona mientras jugás. Durante la llamada el juego no recibe esa tecla, y los botones del mouse no sirven.")
                  : t("In this preview the key only works with the page in front.", "En esta vista previa la tecla solo funciona con la página al frente.")}
          </small>
        </div>
      )}
      {people.map((name) => {
        const value = Math.round((prefs.volumes[name] ?? 1) * 100);
        return (
          <label key={name} className="cset-volume">
            <span>{t(`Volume of ${name}`, `Volumen de ${name}`)}<b>{value}%</b></span>
            <input type="range" className="range" min={0} max={100} step={5} value={value} style={{ "--pct": `${value}%` } as React.CSSProperties}
              onChange={(e) => setPrefs({ volumes: { ...prefs.volumes, [name]: Number(e.target.value) / 100 } })} />
          </label>
        );
      })}
    </div>
  );
}
