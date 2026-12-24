import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ipc, toAppError } from "../lib/ipc";
import { appVersion, checkForUpdate } from "../lib/updater";
import type { UpdateHandle, UpdateInfo } from "../lib/updater";
import { useLauncher } from "./useLauncher";
import { tx, useLanguage } from "../lib/language";

/** First check right after start (the window is already up); then every 6 hours and when you come back to it. */
const FIRST_CHECK_DELAY_MS = 2_000;
/** Coming back to the window re-checks when the last answer is older than this. */
const STALE_AFTER_MS = 30 * 60 * 1000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Time to read that the server stays on before the launcher closes to update. */
const NOTICE_MS = 2_500;

export type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "uptodate"; at: number }
  /** No network, or no release published yet. Quiet on purpose: never an error toast. */
  | { kind: "unreachable"; at: number; message: string }
  | { kind: "available"; info: UpdateInfo }
  /** `progress` is 0..1, or null when the size is unknown. */
  | { kind: "downloading"; info: UpdateInfo; progress: number | null }
  | { kind: "ready"; info: UpdateInfo }
  /** `kept` counts the hosted servers that stay on meanwhile. */
  | { kind: "restarting"; info: UpdateInfo; kept: number }
  | { kind: "error"; info: UpdateInfo; stage: "download" | "install"; message: string };

interface UpdaterCtx {
  state: UpdateState;
  currentVersion: string;
  /** The game is starting or running: restarting is blocked until it exits. */
  gameRunning: boolean;
  /** The small notice (ready / available) is showing; Later hides it for that version. */
  noticeVisible: boolean;
  check: () => void;
  download: () => void;
  restart: () => void;
  retry: () => void;
  dismissNotice: () => void;
}

const Ctx = createContext<UpdaterCtx | null>(null);

export function useUpdater(): UpdaterCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useUpdater must be used inside <UpdaterProvider>");
  return v;
}

export function UpdaterProvider({ children }: { children: ReactNode }) {
  const { settings, launch } = useLauncher();
  const { language } = useLanguage();
  const [state, setState] = useState<UpdateState>({ kind: "idle" });
  const [currentVersion, setCurrentVersion] = useState("");
  const [dismissed, setDismissed] = useState<string | null>(null);

  const handleRef = useRef<UpdateHandle | null>(null);
  const busyRef = useRef(false);
  const autoRef = useRef(settings.autoUpdate);
  autoRef.current = settings.autoUpdate;
  const gameRunning = launch.phase !== "idle";
  const gameRef = useRef(gameRunning);
  gameRef.current = gameRunning;
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    let alive = true;
    void appVersion().then((v) => alive && setCurrentVersion(v));
    return () => {
      alive = false;
    };
  }, []);

  /** Runs the download for the handle already stored; owns the busy flag while it runs. */
  const runDownload = useCallback(async (): Promise<void> => {
    const handle = handleRef.current;
    if (!handle) return;
    const { info } = handle;
    setState({ kind: "downloading", info, progress: 0 });
    let lastStep = -1;
    try {
      await handle.download((fraction) => {
        // Re-render only when the visible percentage changes.
        const step = fraction === null ? -2 : Math.round(fraction * 100);
        if (step === lastStep) return;
        lastStep = step;
        setState({ kind: "downloading", info, progress: fraction });
      });
      setState({ kind: "ready", info });
    } catch (e) {
      setState({ kind: "error", info, stage: "download", message: toAppError(e).message });
    }
  }, []);

  const runCheck = useCallback(async (): Promise<void> => {
    if (busyRef.current) return;
    const cur = stateRef.current.kind;
    // Anything that holds a pending update (or a failure to Retry) is never replaced by a background check.
    if (cur === "downloading" || cur === "ready" || cur === "restarting" || cur === "available" || cur === "error") return;
    busyRef.current = true;
    setState({ kind: "checking" });
    try {
      const handle = await checkForUpdate();
      if (!handle) {
        setState({ kind: "uptodate", at: Date.now() });
        return;
      }
      handleRef.current = handle;
      if (autoRef.current) await runDownload();
      else setState({ kind: "available", info: handle.info });
    } catch (e) {
      setState({ kind: "unreachable", at: Date.now(), message: toAppError(e).message });
    } finally {
      busyRef.current = false;
    }
  }, [runDownload]);

  const download = useCallback(() => {
    if (busyRef.current || !handleRef.current) return;
    busyRef.current = true;
    void runDownload().finally(() => {
      busyRef.current = false;
    });
  }, [runDownload]);

  const restart = useCallback(() => {
    const handle = handleRef.current;
    if (!handle || busyRef.current || gameRef.current) return;
    busyRef.current = true;
    setDismissed(null);
    setState({ kind: "restarting", info: handle.info, kept: 0 });
    // Installing closes the app; hosted servers keep running and are picked up again on the way back.
    ipc.serversPrepareUpdate()
      .then(async (kept) => {
        if (kept > 0) {
          setState({ kind: "restarting", info: handle.info, kept });
          await new Promise((done) => window.setTimeout(done, NOTICE_MS));
        }
        await handle.installAndRestart();
      })
      .catch((e: unknown) => {
        busyRef.current = false;
        const { code, message } = toAppError(e);
        // The notice card shows this and offers to try again.
        setState({
          kind: "error",
          info: handle.info,
          stage: "install",
          message: code === "server_busy"
            ? tx(language, "A server is still starting, stopping or saving. Wait for it to finish and try again.", "Un servidor todavía está iniciando, deteniéndose o guardando el mundo. Esperá a que termine y reintentá.")
            : message,
        });
      });
  }, [language]);

  const retry = useCallback(() => {
    const s = stateRef.current;
    if (s.kind !== "error") return;
    if (s.stage === "download") download();
    else restart();
  }, [download, restart]);

  const dismissNotice = useCallback(() => {
    const s = stateRef.current;
    if (s.kind === "ready" || s.kind === "available") setDismissed(s.info.version);
    // Closing a failed install leaves the update downloaded, for later.
    if (s.kind === "error" && s.stage === "install") {
      setDismissed(s.info.version);
      setState({ kind: "ready", info: s.info });
    }
  }, []);

  /* Background schedule: first check after 8 s, then every 6 h. */
  useEffect(() => {
    const first = window.setTimeout(() => void runCheck(), FIRST_CHECK_DELAY_MS);
    const every = window.setInterval(() => void runCheck(), CHECK_INTERVAL_MS);
    const onVisible = () => {
      const s = stateRef.current;
      const last = s.kind === "uptodate" || s.kind === "unreachable" ? s.at : null;
      if (document.visibilityState === "visible" && last !== null && Date.now() - last > STALE_AFTER_MS) void runCheck();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(every);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [runCheck]);

  /* Turning auto-download on while an update is waiting starts it. */
  useEffect(() => {
    if (settings.autoUpdate && state.kind === "available") download();
  }, [settings.autoUpdate, state.kind, download]);

  const check = useCallback(() => {
    // A manual check also clears an old "Later" so a pending update shows again.
    setDismissed(null);
    void runCheck();
  }, [runCheck]);

  const noticeVisible =
    (state.kind === "ready" || state.kind === "available" || (state.kind === "error" && state.stage === "install")) && dismissed !== state.info.version;

  const value = useMemo<UpdaterCtx>(
    () => ({ state, currentVersion, gameRunning, noticeVisible, check, download, restart, retry, dismissNotice }),
    [state, currentVersion, gameRunning, noticeVisible, check, download, restart, retry, dismissNotice],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
