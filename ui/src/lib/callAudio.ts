/**
 * What the call sounds like in this window: each person's audio, who is talking and the ringtone.
 * The audio engine only exists while there is something to hear.
 */
import { rms, SELF_SPEAK_LEVEL, speaking } from "./call";

/** Key of the local microphone in the set of people talking. */
export const ME = "";
/** Ten readings a second are enough for a "talking" mark, far cheaper than one per frame. */
const TICK_MS = 100;

interface Meter {
  analyser: AnalyserNode;
  source: MediaStreamAudioSourceNode;
  samples: Float32Array<ArrayBuffer>;
  lastLoud: number;
}

/** Output device selection, not yet in every engine nor in the DOM types. */
type Sinkable = { setSinkId?: (id: string) => Promise<void> };

export const canPickSpeaker = (): boolean => typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;

export function createCallAudio(onSpeaking: (who: Set<string>) => void) {
  const players = new Map<string, HTMLAudioElement>();
  const meters = new Map<string, Meter>();
  const volumes = new Map<string, number>();
  let ctx: AudioContext | null = null;
  let timer = 0;
  let ringTimer = 0;
  let ringing = false;
  let output = "";
  let deafened = false;
  let talking = "";

  const route = (target: Sinkable) => {
    if (!output) return;
    // A device that was unplugged falls back to the default one.
    void target.setSinkId?.(output).catch(() => target.setSinkId?.("").catch(() => undefined));
  };
  const context = () => {
    if (!ctx) {
      ctx = new AudioContext();
      route(ctx as Sinkable);
    }
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    return ctx;
  };
  /** With nothing to measure and nothing ringing, the audio engine is closed. */
  const release = () => {
    if (meters.size || ringing || !ctx) return;
    void ctx.close().catch(() => undefined);
    ctx = null;
  };

  const measure = () => {
    const now = performance.now();
    const who = new Set<string>();
    for (const [name, m] of meters) {
      m.analyser.getFloatTimeDomainData(m.samples);
      const s = speaking(rms(m.samples), m.lastLoud, now, name === ME ? SELF_SPEAK_LEVEL : undefined);
      // A suspended engine reads silence: nobody would ever light up.
      if (ctx?.state === "suspended") void ctx.resume().catch(() => undefined);
      m.lastLoud = s.lastLoud;
      if (s.on) who.add(name);
    }
    const next = [...who].sort().join("\n");
    if (next !== talking) {
      talking = next;
      onSpeaking(who);
    }
  };

  const listen = (name: string, stream: MediaStream | null) => {
    meters.get(name)?.source.disconnect();
    meters.delete(name);
    if (stream) {
      const source = context().createMediaStreamSource(stream);
      const analyser = context().createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      meters.set(name, { analyser, source, samples: new Float32Array(analyser.fftSize), lastLoud: -1e9 });
    }
    window.clearInterval(timer);
    if (meters.size) timer = window.setInterval(measure, TICK_MS);
    else {
      talking = "";
      onSpeaking(new Set());
      release();
    }
  };

  const beep = (frequency: number, at: number, length: number, level: number) => {
    const audio = context();
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    const start = audio.currentTime + at;
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(level, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, start + length);
    osc.connect(gain).connect(audio.destination);
    osc.start(start);
    osc.stop(start + length);
  };

  const drop = (name: string) => {
    const el = players.get(name);
    if (!el) return;
    el.pause();
    el.srcObject = null;
    players.delete(name);
  };

  return {
    remote(name: string, stream: MediaStream | null) {
      drop(name);
      if (stream) {
        const el = new Audio();
        el.srcObject = stream;
        el.volume = volumes.get(name) ?? 1;
        el.muted = deafened;
        route(el as Sinkable);
        players.set(name, el);
        void el.play().catch(() => undefined);
      }
      listen(name, stream);
    },
    local: (stream: MediaStream | null) => listen(ME, stream),
    setVolume(name: string, volume: number) {
      volumes.set(name, volume);
      const el = players.get(name);
      if (el) el.volume = volume;
    },
    setDeafened(on: boolean) {
      deafened = on;
      players.forEach((el) => (el.muted = on));
    },
    setOutput(deviceId: string) {
      if (deviceId === output) return;
      output = deviceId;
      const apply = (t: Sinkable) => void t.setSinkId?.(deviceId).catch(() => undefined);
      players.forEach((el) => apply(el as Sinkable));
      if (ctx) apply(ctx as Sinkable);
    },
    /** `in` for a call coming in, `out` while the other side rings, null to stop. */
    ring(kind: "in" | "out" | null) {
      window.clearInterval(ringTimer);
      ringing = kind !== null;
      if (!kind) return release();
      const once = () => {
        if (kind === "in") [587, 740, 880].forEach((hz, i) => beep(hz, i * 0.18, 0.32, 0.16));
        else beep(425, 0, 0.9, 0.05);
      };
      once();
      ringTimer = window.setInterval(once, kind === "in" ? 2_000 : 3_000);
    },
  };
}
