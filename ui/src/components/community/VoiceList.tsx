/** The voice channels of the open community: one click enters, and whoever is inside is listed under each. */
import { useEffect, useRef } from "react";
import { useCall } from "../../hooks/useCall";
import { useLauncher } from "../../hooks/useLauncher";
import { ME } from "../../lib/callAudio";
import { peerStatus } from "../../lib/callText";
import { tx, useLanguage } from "../../lib/language";
import type { CommunityDetail } from "../../lib/types";
import { Elapsed } from "../call/Elapsed";
import { HeadphonesOffIcon, MicOffIcon, PlusIcon, SlidersIcon, SpeakerIcon } from "../glass/Icons";
import { SkinHead } from "../glass/Sidebar";
import type { OpenDialog } from "./CommunityScreen";
import { useServerState } from "../../hooks/useServer";
import { featureOn } from "../../lib/server";
import "../call/call.css";

interface Row {
  name: string;
  talking: boolean;
  muted: boolean;
  deafened: boolean;
  status: string;
  pending: boolean;
}

export function VoiceList({ detail, onDialog }: { detail: CommunityDetail; onDialog: (d: OpenDialog) => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { voice, talking, joinVoice, joining } = useCall();
  const { litoral } = useLauncher();
  const me = litoral?.name ?? "";
  const voiceOn = featureOn(useServerState().status, "voice");
  const channels = detail.voice ?? [];

  // The channel I am in never stays under the scroll, also once the voice bar takes its room.
  const list = useRef<HTMLUListElement>(null);
  const inRoom = voice.phase !== "idle";
  const mineId = joining || (inRoom ? voice.id : 0);
  useEffect(() => {
    if (mineId) list.current?.querySelector('[aria-current="true"]')?.closest("li")?.scrollIntoView({ block: "nearest" });
  }, [mineId, inRoom]);

  /** My channel is shown live; the others as the server last said. */
  const rows = (channel: (typeof channels)[number]): Row[] => {
    if (voice.phase === "idle" || voice.id !== channel.id) {
      const others = channel.members
        .filter((m) => m.username !== me)
        .map((m) => ({ name: m.username, talking: false, muted: false, deafened: false, status: "", pending: false }));
      // I show up with the click, dimmed until the server answers.
      return joining === channel.id ? [{ name: me, talking: false, muted: false, deafened: false, status: t("Connecting…", "Conectando…"), pending: true }, ...others] : others;
    }
    const mine: Row = { name: me, talking: talking.has(ME), muted: voice.muted || voice.deafened, deafened: voice.deafened, status: "", pending: false };
    return [
      mine,
      ...voice.members.map((m) => ({
        name: m.username,
        talking: talking.has(m.username),
        muted: m.muted,
        deafened: m.deafened,
        status: m.state === "connected" ? "" : peerStatus(language, m),
        pending: m.state !== "connected",
      })),
    ];
  };

  return (
    <>
      <p className="comm-kind">{t("Voice", "Voz")}</p>
      {!voiceOn && <p className="comm-off" role="status">{t("Voice is turned off for now.", "La voz está apagada por ahora.")}</p>}
      <ul ref={list}>
        {channels.map((channel) => {
          const on = joining ? joining === channel.id : voice.phase !== "idle" && voice.id === channel.id;
          const inside = rows(channel);
          // One clock per channel: mine comes with each poll, the others with the list.
          const since = inside.length === 0 ? undefined : (voice.phase !== "idle" && voice.id === channel.id ? voice.since : undefined) ?? channel.since;
          return (
            <li key={channel.id}>
              <div className="comm-voice">
                <button type="button" className="comm-channel" data-on={on} aria-current={on ? "true" : undefined} disabled={!voiceOn || voice.busy || joining !== 0}
                  title={!voiceOn ? t("Voice is turned off for now", "La voz está apagada por ahora") : on ? undefined : t(`Join ${channel.name}`, `Entrar a ${channel.name}`)}
                  onClick={() => joinVoice({ channelId: channel.id, channelName: channel.name, communityId: detail.id, communityName: detail.name })}>
                  <SpeakerIcon width={15} height={15} />
                  <span>{channel.name}</span>
                  <Elapsed since={since} />
                </button>
                {detail.owner && (
                  <button type="button" className="comm-voice-edit" aria-label={t(`Edit ${channel.name}`, `Editar ${channel.name}`)} onClick={() => onDialog({ voice: channel.id })}>
                    <SlidersIcon width={13} height={13} />
                  </button>
                )}
              </div>
              {inside.length > 0 && (
                <ul className="comm-inside" aria-label={t(`In ${channel.name}`, `En ${channel.name}`)}>
                  {inside.map((r) => (
                    <li key={r.name} data-talking={r.talking || undefined} data-pending={r.pending || undefined} title={r.status || undefined}>
                      <span className="comm-head"><SkinHead name={r.name} size={22} skin={detail.members.find((m) => m.username === r.name)?.skin ?? null} /></span>
                      <span className="comm-who">{r.name}</span>
                      {r.deafened ? <HeadphonesOffIcon width={12} height={12} /> : r.muted && <MicOffIcon width={12} height={12} />}
                      <span className="sr-only">{`${r.status}${r.muted ? t(", muted", ", silenciado") : ""}${r.talking ? t(", talking", ", hablando") : ""}`}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
        {detail.owner && (
          <li>
            <button type="button" className="comm-channel comm-add comm-add-voice" onClick={() => onDialog("newVoice")}>
              <PlusIcon width={13} height={13} />
              <span>{t("Add voice channel", "Agregar canal de voz")}</span>
            </button>
          </li>
        )}
      </ul>
    </>
  );
}
