/** Binds the call engine to the app: polling, sound, devices, push-to-talk and the notices. */
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { parsePrefs, pollDelay } from "../lib/call";
import type { CallPrefs } from "../lib/call";
import { canPickSpeaker, createCallAudio } from "../lib/callAudio";
import { CallEngine } from "../lib/callEngine";
import type { CallNotice, CallState, PeerLike } from "../lib/callEngine";
import { noticeText } from "../lib/callText";
import { ipc, isTauri } from "../lib/ipc";
import { fakeVoice } from "../lib/mockCalls";
import { tx, useLanguage } from "../lib/language";
import { useLauncher } from "./useLauncher";

const PREFS_KEY = "litoral.call";

export interface Device {
  id: string;
  label: string;
}

interface CallCtx {
  call: CallState;
  /** Who is talking right now; the empty string is me. */
  talking: ReadonlySet<string>;
  prefs: CallPrefs;
  setPrefs: (p: Partial<CallPrefs>) => void;
  mics: Device[];
  speakers: Device[];
  refreshDevices: () => void;
  /** False where the system cannot choose an output. */
  canPickSpeaker: boolean;
  pttError: boolean;
  /** The big call screen inside the chat. */
  stage: boolean;
  setStage: (open: boolean) => void;
  dial: (username: string) => void;
  accept: () => void;
  hangUp: () => void;
  setMuted: (on: boolean) => void;
  setDeafened: (on: boolean) => void;
}

const Ctx = createContext<CallCtx | null>(null);

export function useCall(): CallCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useCall must be used inside <CallProvider>");
  return v;
}

async function getMic(deviceId: string): Promise<MediaStream> {
  // The browser preview never asks for the real microphone.
  if (!isTauri()) return fakeVoice(160, 0.02);
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: deviceId } } });
    } catch (e) {
      // The chosen one was unplugged: use the default.
      if (!(e instanceof DOMException) || (e.name !== "OverconstrainedError" && e.name !== "NotFoundError")) throw e;
    }
  }
  return navigator.mediaDevices.getUserMedia({ audio });
}

const PREVIEW_DEVICES = { mics: [{ id: "usb", label: "Micrófono USB" }], speakers: [{ id: "phones", label: "Auriculares" }] };

async function listDevices(): Promise<{ mics: Device[]; speakers: Device[] }> {
  if (!isTauri()) return PREVIEW_DEVICES;
  const all = await navigator.mediaDevices.enumerateDevices();
  // Names are only given once the microphone has been allowed.
  const of = (kind: MediaDeviceKind) =>
    all.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== "default").map((d, i) => ({ id: d.deviceId, label: d.label || `${kind === "audioinput" ? "Mic" : "Audio"} ${i + 1}` }));
  return { mics: of("audioinput"), speakers: of("audiooutput") };
}

function createStore(events: { notice: (n: CallNotice) => void; me: () => string }) {
  const listeners = new Set<() => void>();
  let talking: ReadonlySet<string> = new Set();
  const emit = () => listeners.forEach((l) => l());
  const audio = createCallAudio((who) => {
    talking = who;
    emit();
  });
  const engine = new CallEngine<MediaStreamTrack, MediaStream>({
    api: { poll: ipc.callPoll, start: ipc.callStart, accept: ipc.callAccept, leave: ipc.callLeave, signal: ipc.callSignal },
    me: events.me,
    // Borrowed edge: RTCPeerConnection has every member of PeerLike, with wider overloads than TypeScript can match.
    createPeer: (config) => new RTCPeerConnection(config) as unknown as PeerLike<MediaStreamTrack, MediaStream>,
    getMic,
    remote: audio.remote,
    local: audio.local,
    notice: events.notice,
    changed: emit,
  });
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => void listeners.delete(l);
  };
  return { engine, audio, subscribe, state: () => engine.snapshot, talking: () => talking };
}

export function CallProvider({ children }: { children: ReactNode }) {
  const { litoral, friends, notify } = useLauncher();
  const { language } = useLanguage();
  const latest = useRef({ litoral, friends, notify, language });
  latest.current = { litoral, friends, notify, language };
  const [store] = useState(() =>
    createStore({
      me: () => latest.current.litoral?.name ?? "",
      notice: (n) => latest.current.notify(noticeText(latest.current.language, n), n.kind === "error" ? "err" : "ok"),
    }),
  );
  const { engine, audio } = store;
  const call = useSyncExternalStore(store.subscribe, store.state);
  const talking = useSyncExternalStore(store.subscribe, store.talking);
  const [prefs, setAll] = useState<CallPrefs>(() => parsePrefs(window.localStorage.getItem(PREFS_KEY)));
  const [devices, setDevices] = useState<{ mics: Device[]; speakers: Device[] }>({ mics: [], speakers: [] });
  const [stage, setStage] = useState(false);
  const [pttError, setPttError] = useState(false);
  const [dialing, setDialing] = useState(0);

  const setPrefs = useCallback((p: Partial<CallPrefs>) => {
    setAll((old) => {
      const next = { ...old, ...p };
      window.localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  useEffect(() => void engine.setMic(prefs.mic), [engine, prefs.mic]);
  useEffect(() => audio.setOutput(prefs.speaker), [audio, prefs.speaker]);
  useEffect(() => Object.entries(prefs.volumes).forEach(([n, v]) => audio.setVolume(n, v)), [audio, prefs.volumes]);
  useEffect(() => audio.setDeafened(call.deafened), [audio, call.deafened]);

  const refreshDevices = useCallback(() => {
    listDevices().then(setDevices, () => undefined);
  }, []);
  const live = call.phase !== "idle";
  useEffect(() => {
    if (!live) return;
    refreshDevices();
    navigator.mediaDevices?.addEventListener("devicechange", refreshDevices);
    return () => navigator.mediaDevices?.removeEventListener("devicechange", refreshDevices);
  }, [live, refreshDevices]);

  // Asking the server: only signed in and with friends, quicker while something is happening.
  const signedIn = !!litoral;
  const hasFriends = !!friends?.friends.length;
  const online = !!friends?.friends.some((f) => f.online);
  useEffect(() => {
    if (!signedIn || (!hasFriends && !live)) return;
    let alive = true;
    let timer = 0;
    const loop = async () => {
      await engine.tick();
      if (alive) timer = window.setTimeout(loop, pollDelay(engine.snapshot.phase, engine.settled, online));
    };
    void loop();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [engine, signedIn, hasFriends, online, live, call.phase, dialing]);

  useEffect(() => {
    if (!signedIn) void engine.hangUp();
  }, [engine, signedIn]);

  // Keeps the window alive during a call; see `call_set_active`.
  useEffect(() => {
    ipc.callSetActive(live).catch(() => undefined);
    if (!live) setStage(false);
  }, [live]);

  const ringKind = call.phase === "incoming" ? "in" : call.phase === "outgoing" ? "out" : null;
  useEffect(() => {
    audio.ring(ringKind);
    return () => audio.ring(null);
  }, [audio, ringKind]);
  useEffect(() => {
    if (call.phase === "incoming") ipc.callAnnounce(call.from).catch(() => undefined);
  }, [call.phase, call.id, call.from]);

  // Push-to-talk reserves the key only while connected to a call.
  const pttKey = prefs.ptt && (call.phase === "active" || call.phase === "outgoing") ? prefs.pttKey : null;
  useEffect(() => {
    engine.setPushToTalk(prefs.ptt);
    setPttError(false);
    if (!pttKey) return;
    let alive = true;
    const stop = ipc.onPtt((down) => engine.setTalking(down));
    ipc.callPttKey(pttKey).catch(() => {
      if (!alive) return;
      setPttError(true);
      const { language: l, notify: say } = latest.current;
      say(tx(l, "That push-to-talk key is taken by another program. Choose another one.", "Otro programa ya usa esa tecla para hablar. Elegí otra."), "err");
    });
    return () => {
      alive = false;
      stop();
      engine.setTalking(false);
      ipc.callPttKey(null).catch(() => undefined);
    };
  }, [engine, pttKey, prefs.ptt]);

  const value: CallCtx = {
    call,
    talking,
    prefs,
    setPrefs,
    mics: devices.mics,
    speakers: devices.speakers,
    refreshDevices,
    canPickSpeaker: canPickSpeaker(),
    pttError,
    stage,
    setStage,
    dial: (username) => void engine.start(username).then(() => setDialing((n) => n + 1)),
    accept: () => void engine.accept(),
    hangUp: () => void engine.hangUp(),
    setMuted: (on) => engine.setMuted(on),
    setDeafened: (on) => engine.setDeafened(on),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
