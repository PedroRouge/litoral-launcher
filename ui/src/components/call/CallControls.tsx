/** The round buttons of a call, with the device panel. */
import { useEffect, useRef, useState } from "react";
import { useCall } from "../../hooks/useCall";
import { tx, useLanguage } from "../../lib/language";
import { HangUpIcon, HeadphonesIcon, HeadphonesOffIcon, MicIcon, MicOffIcon, PhoneIcon, SlidersIcon } from "../glass/Icons";
import { CallSettings } from "./CallSettings";

/** `room` drives the voice channel I am in instead of a friend call. */
export function CallControls({ small = false, room = false, children }: { small?: boolean; room?: boolean; children?: React.ReactNode }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const ctx = useCall();
  const { accept, setMuted, setDeafened } = ctx;
  const call = room ? ctx.voice : ctx.call;
  const hangUp = room ? ctx.leaveVoice : ctx.hangUp;
  const leaveLabel = room ? t("Leave the voice channel", "Salir del canal de voz") : t("Hang up", "Colgar");
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const size = small ? 17 : 21;

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>("select, button, input")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.stopPropagation();
      setOpen(false);
      opener.current?.focus();
    };
    const onDown = (e: MouseEvent) => {
      const at = e.target as Node;
      if (!panel.current?.contains(at) && !opener.current?.contains(at)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  if (call.phase === "incoming") {
    return (
      <div className="cctl" data-small={small || undefined}>
        <button type="button" className="cbtn cbtn-accept" disabled={call.busy} onClick={accept}>
          <PhoneIcon width={size} height={size} />
          <span>{t("Accept", "Aceptar")}</span>
        </button>
        <button type="button" className="cbtn cbtn-hang" onClick={hangUp}>
          <HangUpIcon width={size} height={size} />
          <span>{t("Decline", "Rechazar")}</span>
        </button>
        {children}
      </div>
    );
  }
  const muted = call.muted || call.deafened;
  const toggle = (label: string, pressed: boolean, on: () => void, icon: React.ReactNode) => (
    <button type="button" className="cbtn" aria-label={label} title={label} aria-pressed={pressed} onClick={on}>{icon}</button>
  );
  return (
    <div className="cctl" data-small={small || undefined}>
      {toggle(t("Mute microphone", "Silenciar micrófono"), muted, () => setMuted(!muted), muted ? <MicOffIcon width={size} height={size} /> : <MicIcon width={size} height={size} />)}
      {toggle(t("Deafen", "Ensordecer"), call.deafened, () => setDeafened(!call.deafened), call.deafened ? <HeadphonesOffIcon width={size} height={size} /> : <HeadphonesIcon width={size} height={size} />)}
      <button ref={opener} type="button" className="cbtn" aria-label={t("Audio devices and volume", "Dispositivos y volumen")} title={t("Audio devices and volume", "Dispositivos y volumen")} aria-expanded={open} onClick={() => setOpen(!open)}>
        <SlidersIcon width={size} height={size} />
      </button>
      {children}
      <button type="button" className="cbtn cbtn-hang" aria-label={leaveLabel} title={leaveLabel} onClick={hangUp}>
        <HangUpIcon width={size} height={size} />
      </button>
      {open && (
        <div ref={panel} className="cpanel" role="dialog" aria-label={t("Audio devices and volume", "Dispositivos y volumen")}>
          <CallSettings people={call.members.filter((m) => m.state !== "ringing").map((m) => m.username)} />
        </div>
      )}
    </div>
  );
}
