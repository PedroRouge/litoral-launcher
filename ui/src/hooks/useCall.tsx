/** Binds the call engine to the app: polling, sound, devices, push-to-talk and the notices. */
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { parsePrefs, pollDelay } from "../lib/call";
import type { CallPrefs } from "../lib/call";
import { canPickSpeaker, createCallAudio } from "../lib/callAudio";
import { CallEngine } from "../lib/callEngine";
import type { CallApi, CallDeps, CallNotice, CallState, PeerLike } from "../lib/callEngine";
import { noticeText, roomNoticeText } from "../lib/callText";
import { ipc, isTauri } from "../lib/ipc";
import { fakeVoice } from "../lib/mockCalls";
import { connectSfu } from "../lib/sfu";
import { tx, useLanguage } from "../lib/language";
import { useLauncher } from "./useLauncher";

const PREFS_KEY = "litoral.call";

export interface Device {
  id: string;
  label: string;
}

/** The voice channel being joined, as the bar names it. */
export interface VoiceRoom {
  channelId: number;
  channelName: string;
  communityId: number;
  communityName: string;
}

interface CallCtx {
  call: CallState;
  /** The voice channel I am in; `phase` is `idle` outside one. */
  voice: CallState;
  room: VoiceRoom | null;
  /** Enters with one click, leaving whatever call or channel I was in. */
  joinVoice: (room: VoiceRoom) => void;
  /** The channel being entered, so it lights up with the click; 0 otherwise. */
  joining: number;
  leaveVoice: () => void;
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
  /** Tries again with someone who did not connect. */
  retry: (username: string) => void;
}

/** Where the focus goes when the button that was pressed disappears, best first. */
const FOCUS_NEXT = [".cbtn-accept", ".cctl button", ".conv-call:not(:disabled)", ".chat-back", "[data-chat]"];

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

const CALLS: CallApi = {
  poll: ipc.callPoll,
  start: ipc.callStart,
  accept: ipc.callAccept,
  leave: ipc.callLeave,
  signal: ipc.callSignal,
  escalate: ipc.callEscalate,
  token: ipc.callToken,
};

/** A voice channel speaks the same protocol as a call; its id is the channel's. */
function voiceApi(): CallApi {
  let channel = 0;
  return {
    poll: (after) => ipc.voicePoll(channel, after),
    start: async (id) => {
      channel = Number(id);
      await ipc.voiceJoin(channel);
      return channel;
    },
    // Nobody rings in a channel.
    accept: async () => undefined,
    leave: ipc.voiceLeave,
    signal: ipc.voiceSignal,
    escalate: ipc.voiceEscalate,
    token: ipc.voiceToken,
  };
}

interface StoreEvents {
  notice: (n: CallNotice) => void;
  roomNotice: (n: CallNotice) => void;
  me: () => string;
}

function createStore(events: StoreEvents) {
  const listeners = new Set<() => void>();
  let talking: ReadonlySet<string> = new Set();
  const emit = () => listeners.forEach((l) => l());
  const audio = createCallAudio((who) => {
    talking = who;
    emit();
  });
  const shared: Omit<CallDeps<MediaStreamTrack, MediaStream>, "api" | "notice"> = {
    me: events.me,
    // Borrowed edge: RTCPeerConnection has every member of PeerLike, with wider overloads than TypeScript can match.
    createPeer: (config) => new RTCPeerConnection(config) as unknown as PeerLike<MediaStreamTrack, MediaStream>,
    getMic,
    remote: audio.remote,
    local: audio.local,
    changed: emit,
    sfu: connectSfu,
  };
  // Only one of the two ever holds the microphone: entering one leaves the other.
  const engine = new CallEngine({ ...shared, api: CALLS, notice: events.notice });
  const channels = new CallEngine({ ...shared, api: voiceApi(), notice: events.roomNotice, room: true });
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => void listeners.delete(l);
  };
  return { engine, channels, audio, subscribe, state: () => engine.snapshot, voice: () => channels.snapshot, talking: () => talking };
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
      roomNotice: (n) => latest.current.notify(roomNoticeText(latest.current.language, n), n.kind === "error" ? "err" : "ok"),
    }),
  );
  const { engine, channels, audio } = store;
  const call = useSyncExternalStore(store.subscribe, store.state);
  const voice = useSyncExternalStore(store.subscribe, store.voice);
  const [room, setRoom] = useState<VoiceRoom | null>(null);
  const talking = useSyncExternalStore(store.subscribe, store.talking);
  const [prefs, setAll] = useState<CallPrefs>(() => parsePrefs(window.localStorage.getItem(PREFS_KEY)));
  const [devices, setDevices] = useState<{ mics: Device[]; speakers: Device[] }>({ mics: [], speakers: [] });
  const [stage, setStage] = useState(false);
  const [pttError, setPttError] = useState(false);
  const [dialing, setDialing] = useState(0);
  /** The button just pressed, while it may still disappear. */
  const pressed = useRef<Element | null>(null);

  const setPrefs = useCallback((p: Partial<CallPrefs>) => {
    setAll((old) => {
      const next = { ...old, ...p };
      window.localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  useEffect(() => {
    void engine.setMic(prefs.mic);
    void channels.setMic(prefs.mic);
  }, [engine, channels, prefs.mic]);
  useEffect(() => audio.setOutput(prefs.speaker), [audio, prefs.speaker]);
  useEffect(() => Object.entries(prefs.volumes).forEach(([n, v]) => audio.setVolume(n, v)), [audio, prefs.volumes]);
  useEffect(() => audio.setDeafened(call.deafened || voice.deafened), [audio, call.deafened, voice.deafened]);

  const refreshDevices = useCallback(() => {
    listDevices().then(setDevices, () => undefined);
  }, []);
  const inRoom = voice.phase !== "idle";
  const live = call.phase !== "idle" || inRoom;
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

  // A channel is only asked about while I am in it.
  useEffect(() => {
    if (!inRoom) return;
    let alive = true;
    let timer = 0;
    const loop = async () => {
      await channels.tick();
      if (alive) timer = window.setTimeout(loop, channels.settled ? 4_000 : 1_000);
    };
    void loop();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [channels, inRoom, room?.channelId]);

  useEffect(() => {
    if (signedIn) return;
    void engine.hangUp();
    void channels.hangUp();
  }, [engine, channels, signedIn]);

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
  const pttKey = prefs.ptt && (call.phase === "active" || call.phase === "outgoing" || inRoom) ? prefs.pttKey : null;
  useEffect(() => {
    engine.setPushToTalk(prefs.ptt);
    channels.setPushToTalk(prefs.ptt);
    setPttError(false);
    if (!pttKey) return;
    let alive = true;
    const stop = ipc.onPtt((down) => {
      engine.setTalking(down);
      channels.setTalking(down);
    });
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
      channels.setTalking(false);
      ipc.callPttKey(null).catch(() => undefined);
    };
  }, [engine, channels, pttKey, prefs.ptt]);

  // Follows the pressed button until it is gone; it never takes the focus from somewhere else.
  useEffect(() => {
    const from = pressed.current;
    if (!from || call.busy) return;
    const at = document.activeElement;
    // Still there and usable: the change that removes it may come with a later poll.
    if (at === from && from.isConnected && !(from as HTMLButtonElement).disabled) return;
    pressed.current = null;
    if (at && at !== from && at !== document.body) return;
    FOCUS_NEXT.map((s) => document.querySelector<HTMLElement>(s)).find(Boolean)?.focus();
  }, [call, stage]);

  /** Every action here can remove or disable the button that started it. */
  const act = <A extends unknown[]>(run: (...args: A) => void) => (...args: A) => {
    pressed.current = document.activeElement;
    run(...args);
  };

  const [joining, setJoining] = useState(0);
  const entering = useRef(false);
  const joinVoice = async (next: VoiceRoom) => {
    if (entering.current || channels.snapshot.busy || (channels.snapshot.phase !== "idle" && channels.snapshot.id === next.channelId)) return;
    entering.current = true;
    setJoining(next.channelId);
    try {
      // A ringing call is left ringing: entering a channel does not answer nor decline it.
      if (engine.snapshot.phase !== "incoming") await engine.hangUp();
      await channels.hangUp();
      setRoom(next);
      await channels.enter(next.channelId);
    } finally {
      entering.current = false;
      setJoining(0);
    }
  };

  const value: CallCtx = {
    voice,
    room,
    joinVoice: (next) => void joinVoice(next),
    joining,
    leaveVoice: act(() => void channels.hangUp()),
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
    setStage: act(setStage),
    dial: act((username: string) => void channels.hangUp().then(() => engine.start(username)).then(() => setDialing((n) => n + 1))),
    accept: act(() => void channels.hangUp().then(() => engine.accept())),
    hangUp: act(() => void engine.hangUp()),
    retry: act((username: string) => (channels.snapshot.phase === "idle" ? engine : channels).retry(username)),
    setMuted: (on) => {
      engine.setMuted(on);
      channels.setMuted(on);
    },
    setDeafened: (on) => {
      engine.setDeafened(on);
      channels.setDeafened(on);
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
