import { useEffect, useRef, useState } from "react";
import { formatDuration, peaks } from "../../lib/chat";
import { tx, useLanguage } from "../../lib/language";
import { PauseIcon, PlayIcon } from "../glass/Icons";

const BARS = 44;

async function waveform(data: ArrayBuffer): Promise<{ bars: number[]; seconds: number }> {
  // Offline: decodes without opening an audio device, however many players are on screen.
  // decodeAudioData takes ownership of the buffer, so it gets a copy.
  const audio = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(data.slice(0));
  return { bars: peaks(audio.getChannelData(0), BARS), seconds: audio.duration };
}

interface Props {
  /** Null until downloaded; `onNeed` asks for it. */
  src: string | null;
  data: ArrayBuffer | null;
  durationMs?: number | null;
  onNeed?: () => void;
  loading?: boolean;
  label: string;
}

/** The bars are the real shape of the recording; they fill as it plays and can be clicked to jump. */
export function AudioPlayer({ src, data, durationMs, onNeed, loading, label }: Props) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const audio = useRef<HTMLAudioElement>(null);
  const [wave, setWave] = useState<{ bars: number[]; seconds: number } | null>(null);
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [broken, setBroken] = useState(false);
  const wantsPlay = useRef(false);

  useEffect(() => {
    if (!data) return;
    let alive = true;
    waveform(data).then((w) => alive && setWave(w), () => undefined);
    return () => { alive = false; };
  }, [data]);

  useEffect(() => {
    if (src && wantsPlay.current) {
      wantsPlay.current = false;
      void audio.current?.play().catch(() => setBroken(true));
    }
  }, [src]);

  const seconds = wave?.seconds ?? (durationMs ?? 0) / 1000;
  const toggle = () => {
    const el = audio.current;
    if (!src || !el) {
      wantsPlay.current = true;
      onNeed?.();
      return;
    }
    if (el.paused) void el.play().catch(() => setBroken(true));
    else el.pause();
  };

  return (
    <div className="caudio" role="group" aria-label={label}>
      <button type="button" className="caudio-play" onClick={toggle} disabled={loading} aria-label={playing ? t("Pause", "Pausar") : t("Play", "Reproducir")}>
        {playing ? <PauseIcon width={16} height={16} /> : <PlayIcon width={16} height={16} />}
      </button>
      <div
        className="caudio-wave"
        role="slider"
        tabIndex={0}
        aria-label={t("Position", "Posición")}
        aria-valuemin={0}
        aria-valuemax={Math.round(seconds)}
        aria-valuenow={Math.round(at)}
        onClick={(e) => {
          const el = audio.current;
          if (!el || !src || !seconds) return toggle();
          const box = e.currentTarget.getBoundingClientRect();
          el.currentTime = ((e.clientX - box.left) / box.width) * seconds;
          setAt(el.currentTime);
        }}
        onKeyDown={(e) => {
          const el = audio.current;
          if (!el || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
          e.preventDefault();
          el.currentTime = Math.max(0, el.currentTime + (e.key === "ArrowLeft" ? -5 : 5));
          setAt(el.currentTime);
        }}
      >
        {(wave?.bars ?? Array<number>(BARS).fill(0.18)).map((v, i) => (
          <i key={i} data-on={seconds > 0 && i / BARS < at / seconds} style={{ height: `${Math.max(12, v * 100)}%` }} />
        ))}
      </div>
      <span className="caudio-time">{broken ? t("Cannot play", "No se puede oír") : loading ? t("Loading…", "Cargando…") : seconds ? formatDuration(playing || at ? at : seconds) : "–:––"}</span>
      <audio
        ref={audio}
        src={src ?? undefined}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onTimeUpdate={(e) => setAt(e.currentTarget.currentTime)}
        onEnded={() => { setPlaying(false); setAt(0); }}
      />
    </div>
  );
}
