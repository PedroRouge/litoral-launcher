import { useServerState } from "./useServer";
import { serverStore } from "../lib/server";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { AppError, ipc, isCancelled, prefs, toAppError } from "../lib/ipc";
import { cache } from "../lib/cache";
import { codeText } from "../lib/errorText";
import { skinImage } from "../lib/skinImage";
import { tx, useLanguage } from "../lib/language";
import { PRESENCE_MS, pollMs, useLightMode } from "../lib/lightMode";
import { useInstallQueue } from "./useInstallQueue";
import type { InstallJob } from "./useInstallQueue";
import type {
  FailedFile,
  Accounts,
  FriendsState,
  LitoralAccount,
  AppSettings,
  BlockedFile,
  GameLog,
  InstallProgress,
  Instance,
  InstancePatch,
  LaunchPhase,
  NewInstance,
} from "../lib/types";
import type { CommunityInvite, CommunitySummary } from "../lib/types";

export type LaunchState =
  | { phase: "idle" }
  | { phase: LaunchPhase; instanceId: string; progress: number; message: string; stage?: string };

export interface Toast {
  text: string;
  tone: "ok" | "err";
}

/** Persistent launch failure shown under the PLAY button until the next attempt. */
export interface LaunchError {
  instanceId: string;
  message: string;
  /** Stable backend code (`rust_needs_litoral_account`, `rust_no_vulkan`...) when there is one. */
  code?: string | null;
  /** `GameExit.detail` of a Rust exit (`distro=debian lib=...`): picks the command shown. */
  detail?: string;
  /** Exit code of the process, for the report. */
  exitCode?: number;
}

export type View = "news" | "play" | "instances" | "mods" | "friends" | "communities" | "servers" | "settings" | "console" | "chat";

const FAILED_KEY = "litoral.failedFiles";

export type { InstallJob };

interface LauncherCtx {
  view: View;
  setView: (v: View) => void;
  instances: Instance[];
  loading: boolean;
  error: string | null;
  reload: () => void;
  selectedId: string | null;
  selected: Instance | null;
  select: (id: string) => void;
  totalRamMb: number;
  setRam: (id: string, ramMb: number) => void;
  createInstance: (n: NewInstance) => Promise<void>;
  updateInstance: (id: string, p: InstancePatch) => Promise<void>;
  deleteInstance: (id: string) => Promise<void>;
  launch: LaunchState;
  launchError: LaunchError | null;
  /** The Rust client was fixed (reinstalled): its start-up or exit error no longer applies. */
  clearRustError: () => void;
  /** `server` opens the game straight into it (joining a friend), signed in with the Litoral account. */
  play: (id: string, server?: string) => Promise<void>;
  kill: () => Promise<void>;
  logs: GameLog[];
  clearLogs: () => void;
  settings: AppSettings;
  updateSettings: (p: Partial<AppSettings>) => void;
  accounts: Accounts;
  setAccount: (name: string) => void;
  addAccount: (name: string) => void;
  /** Signed-in Litoral account (null when signed out or not yet loaded). */
  litoral: LitoralAccount | null;
  /** PNG data URL of the signed-in Litoral account's skin, for the profile head. */
  litoralSkin: string | null;
  /** Unread chat messages across all friends (0 when signed out). */
  chatUnread: number;
  /** The same, per friend. */
  unreadBy: Record<string, number>;
  refreshUnread: () => void;
  /** My communities with what is unread; null until the first answer. */
  communities: CommunitySummary[] | null;
  communityInvites: CommunityInvite[];
  inboxError: AppError | null;
  /** Friend whose conversation the chat screen shows. */
  chatPeer: string | null;
  /** Opens the full-window chat. */
  openChat: (username: string) => void;
  /** Reloads the skin shown in the profile head (after changing it in the launcher). */
  refreshSkin: () => void;
  /** Friends of the signed-in Litoral account; null until loaded or when signed out. */
  friends: FriendsState | null;
  /** Reloads friends and requests, and returns the fresh list. */
  refreshFriends: () => Promise<FriendsState | null>;
  /** True when Play should use the Litoral account instead of the offline name. */
  useLitoral: boolean;
  chooseLitoral: (on: boolean) => void;
  signInLitoral: (server: string, username: string, password: string) => Promise<void>;
  signOutLitoral: () => Promise<void>;
  toast: Toast | null;
  /** Surfaces a message in the global toast (errors stay longer and are announced). */
  notify: (text: string, tone?: Toast["tone"]) => void;
  /** Closes the toast now. */
  dismissToast: () => void;
  /** Pauses (true) or restarts (false) the toast's auto-close, so it stays while the pointer or focus is on it. */
  holdToast: (held: boolean) => void;
  /** Re-reads the instance list (mod counts, new instances from packs). */
  refreshInstances: () => Promise<Instance[]>;
  /** True while the game for this instance is starting or running (mods are locked). */
  gameBusy: (instanceId: string) => boolean;
  /** CurseForge key present (stored or env var); null until first checked. */
  cfConnected: boolean | null;
  setCfConnected: (v: boolean) => void;
  /** The install running in the background, if any. */
  job: InstallJob | null;
  /** Downloads waiting their turn, oldest first. */
  queued: InstallJob[];
  removeQueued: (id: number) => void;
  paused: boolean;
  togglePause: () => Promise<void>;
  cancelJob: (what?: "download" | "import") => Promise<void>;
  /** Files that could not be downloaded, per instance, until dismissed. */
  failures: Record<string, FailedFile[]>;
  setFailures: (instanceId: string, files: FailedFile[]) => void;
  /** Queues an install that survives closing its dialog; reports the outcome with a toast. */
  runInstall: <T>(title: string, pack: boolean, instanceId: string | null, run: () => Promise<T>, quiet?: boolean, kind?: "import") => Promise<T>;
  /** Latest `install-progress` of the running install; never goes backwards. */
  install: InstallProgress | null;
  resetInstall: () => void;
  /** Files that must be downloaded by hand, per instance. */
  pending: Record<string, BlockedFile[]>;
  setPending: (instanceId: string, files: BlockedFile[]) => void;
  addPending: (instanceId: string, files: BlockedFile[]) => void;
}

const PENDING_KEY = "mcl.pending.v1";
function loadPending(): Record<string, BlockedFile[]> {
  try {
    const raw = window.localStorage.getItem(PENDING_KEY);
    return raw ? (JSON.parse(raw) as Record<string, BlockedFile[]>) : {};
  } catch {
    return {};
  }
}

const Ctx = createContext<LauncherCtx | null>(null);

export function useLauncher(): LauncherCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useLauncher must be used inside <LauncherProvider>");
  return v;
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** First line, capped: multi-line installer output stays complete in the Console, not in toasts. */
const brief = (text: string): string => {
  const first = text.split("\n").find((l) => l.trim()) ?? text;
  const line = first.trim();
  return line.length > 140 ? `${line.slice(0, 139)}\u2026` : line;
};
const toastText = (text: string): string => {
  const b = brief(text);
  return b === text.trim() ? b : `${b} See the console for details.`;
};

export function LauncherProvider({ children }: { children: ReactNode }) {
  const [lightMode] = useLightMode();
  const [view, setView] = useState<View>("news");
  const [instances, setInstances] = useState<Instance[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [totalRamMb, setTotalRamMb] = useState(16 * 1024);
  const [launch, setLaunch] = useState<LaunchState>({ phase: "idle" });
  const [logs, setLogs] = useState<GameLog[]>([]);
  const [settings, setSettings] = useState<AppSettings>(() => prefs.loadSettings());
  const [accounts, setAccounts] = useState<Accounts>(() => prefs.loadAccounts());
  const [litoral, setLitoral] = useState<LitoralAccount | null>(null);
  const litoralRef = useRef<LitoralAccount | null>(null);
  litoralRef.current = litoral;
  const [litoralSkin, setLitoralSkin] = useState<string | null>(null);
  const [unreadBy, setUnreadBy] = useState<Record<string, number>>({});
  const chatUnread = Object.values(unreadBy).reduce((n, c) => n + c, 0);
  const [communities, setCommunities] = useState<CommunitySummary[] | null>(null);
  const [communityInvites, setCommunityInvites] = useState<CommunityInvite[]>([]);
  const [inboxError, setInboxError] = useState<AppError | null>(null);
  const viewRef = useRef<View>("news");
  viewRef.current = view;
  const [chatPeer, setChatPeer] = useState<string | null>(null);
  const openChatRef = useRef<string | null>(null);
  openChatRef.current = view === "chat" ? chatPeer : null;
  const [unreadTick, setUnreadTick] = useState(0);
  const seenChat = useRef<Record<string, number>>({});
  const [friends, setFriends] = useState<FriendsState | null>(null);
  const [useLitoralPref, setUseLitoralPref] = useState<boolean>(() => prefs.loadUseLitoral());
  const [toast, setToast] = useState<Toast | null>(null);
  const [launchError, setLaunchError] = useState<LaunchError | null>(null);
  const [bootTick, setBootTick] = useState(0);
  const [cfConnected, setCfConnected] = useState<boolean | null>(null);
  const [install, setInstall] = useState<InstallProgress | null>(null);
  const [paused, setPaused] = useState(false);
  const { language } = useLanguage();
  const languageRef = useRef(language);
  languageRef.current = language;
  const [pending, setPendingState] = useState<Record<string, BlockedFile[]>>(loadPending);

  const toastTimer = useRef<number>(0);
  const logBuf = useRef<GameLog[]>([]);
  const logTimer = useRef<number>(0);
  const ramTimer = useRef<number>(0);
  const logsRef = useRef<GameLog[]>([]);
  logsRef.current = logs;
  const instancesRef = useRef(instances);
  instancesRef.current = instances;
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  // Only honour the choice while an account is actually signed in.
  const useLitoral = useLitoralPref && litoral !== null;
  const useLitoralRef = useRef(useLitoral);
  useLitoralRef.current = useLitoral;

  const toastTone = useRef<Toast["tone"]>("ok");
  // The pointer (or focus) is on the toast: a new message must not start a timer that removes it from under the cursor.
  const toastHeld = useRef(false);
  const armToast = useCallback(() => {
    window.clearTimeout(toastTimer.current);
    if (toastHeld.current) return;
    toastTimer.current = window.setTimeout(() => setToast(null), toastTone.current === "err" ? 8000 : 3200);
  }, []);
  const flash = useCallback((text: string, tone: Toast["tone"] = "ok") => {
    setToast({ text, tone });
    toastTone.current = tone;
    armToast();
  }, [armToast]);
  const dismissToast = useCallback(() => {
    window.clearTimeout(toastTimer.current);
    // The toast unmounts, so its pointerleave will never come.
    toastHeld.current = false;
    setToast(null);
  }, []);
  const holdToast = useCallback((held: boolean) => {
    toastHeld.current = held;
    if (held) window.clearTimeout(toastTimer.current);
    else armToast();
  }, [armToast]);
  const flashErr = useCallback((e: unknown) => flash(msg(e), "err"), [flash]);

  /* boot (and retry) */
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const [list, ram, past, running] = await Promise.all([
          ipc.listInstances(),
          ipc.systemRamMb(),
          ipc.getLogs(),
          ipc.runningInstance(),
        ]);
        if (!alive) return;
        setInstances(list);
        setSelectedId((cur) => cur ?? list[0]?.id ?? null);
        setTotalRamMb(ram);
        setLogs(past);
        if (running) {
          setSelectedId(running);
          setLaunch((cur) => cur.phase === "idle"
            ? { phase: "running", instanceId: running, progress: 1, message: "Running" }
            : cur);
        }
      } catch (e) {
        if (alive) setError(msg(e));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [bootTick]);

  const reload = useCallback(() => setBootTick((n) => n + 1), []);

  /* CurseForge key status (the key itself never reaches the webview) */
  useEffect(() => {
    let alive = true;
    ipc.cfKeyStatus().then(
      (ok) => alive && setCfConnected(ok),
      () => alive && setCfConnected(false),
    );
    return () => {
      alive = false;
    };
  }, []);

  const refreshInstances = useCallback(async () => {
    const list = await ipc.listInstances();
    setInstances(list);
    return list;
  }, []);

  const setPending = useCallback((instanceId: string, files: BlockedFile[]) => {
    setPendingState((prev) => {
      const next = { ...prev };
      if (files.length === 0) delete next[instanceId];
      else next[instanceId] = files;
      try {
        window.localStorage.setItem(PENDING_KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable: pending files stay in memory */
      }
      return next;
    });
  }, []);

  const addPending = useCallback((instanceId: string, files: BlockedFile[]) => {
    if (files.length === 0) return;
    setPendingState((prev) => {
      const cur = prev[instanceId] ?? [];
      const merged = [...cur, ...files.filter((f) => !cur.some((c) => c.fileId === f.fileId && c.projectId === f.projectId))];
      const next = { ...prev, [instanceId]: merged };
      try {
        window.localStorage.setItem(PENDING_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const [failures, setFailureState] = useState<Record<string, FailedFile[]>>(() => {
    try {
      return JSON.parse(window.localStorage.getItem(FAILED_KEY) ?? "{}") as Record<string, FailedFile[]>;
    } catch {
      return {};
    }
  });
  const setFailures = useCallback((instanceId: string, files: FailedFile[]) => {
    setFailureState((prev) => {
      const next = { ...prev };
      if (files.length === 0) delete next[instanceId];
      else next[instanceId] = files;
      try {
        window.localStorage.setItem(FAILED_KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable: the list stays in memory */
      }
      return next;
    });
  }, []);

  /* download queue */
  const execute = useCallback(async (next: InstallJob, run: () => Promise<unknown>) => {
    const t = (en: string, es: string) => tx(languageRef.current, en, es);
    const { title, instanceId } = next;
    setInstall(null);
    setPaused(false);
    try {
      const result = await run();
      await refreshInstances().catch(() => undefined);
      // The dialog may be closed by now: keep what failed on the instance and say so.
      const out = (result ?? {}) as { instance?: { id: string }; instanceId?: string; failedFiles?: FailedFile[]; failed?: string[]; blockedFiles?: unknown[] };
      const failed = out.failedFiles ?? (out.failed ?? []).map((name, i) => ({ projectId: 0, fileId: i, name, reason: "" }));
      const owner = out.instance?.id ?? out.instanceId ?? instanceId;
      if (owner) setFailures(owner, failed);
      const blocked = out.blockedFiles?.length ?? 0;
      if (failed.length > 0) flash(t(`${title}: files that failed to download: ${failed.length}. See it in Instances.`, `${title}: archivos que fallaron: ${failed.length}. Miralo en Instancias.`), "err");
      else if (blocked > 0) flash(t(`${title}: files to download by hand: ${blocked}. See it in Instances.`, `${title}: archivos para descargar a mano: ${blocked}. Miralo en Instancias.`), "err");
      else flash(t(`${title} is ready.`, `${title} ya está listo.`));
      return result;
    } catch (e) {
      await refreshInstances().catch(() => undefined);
      // The cancel toast comes from `cancelJob`, so it shows once and for every kind of download.
      if (isCancelled(e)) { /* already announced */ }
      else if (!next.quiet) flash(t(`Could not install ${title}: ${msg(e)}`, `No se pudo instalar ${title}: ${msg(e)}`), "err");
      throw e;
    } finally {
      setPaused(false);
    }
  }, [flash, refreshInstances, setFailures]);
  const dropped = useCallback(() => new AppError("Download cancelled.", "cancelled"), []);
  const { job, jobRef, queued, enqueue: runInstall, removeQueued: dropQueued, bindInstance } = useInstallQueue(execute, dropped);
  const removeQueued = useCallback((id: number) => dropQueued((j) => j.id === id), [dropQueued]);
  const isInstalling = useCallback((id: string) => jobRef.current?.instanceId === id, [jobRef]);
  // Another dialog must not wipe the progress of the install in the background.
  const resetInstall = useCallback(() => { if (!jobRef.current) setInstall(null); }, [jobRef]);

  const togglePause = useCallback(async () => {
    try {
      await ipc.installPause(!paused);
      setPaused(!paused);
    } catch (e) {
      flashErr(e);
    }
  }, [paused, flashErr]);

  const cancelJob = useCallback(async (what: "download" | "import" = "download") => {
    try {
      await ipc.installCancel();
      // An import announces itself (in its dialog, or with a toast when it runs in the background).
      if (what !== "import") flash(tx(languageRef.current, "Download cancelled.", "Descarga cancelada."));
    } catch (e) {
      flashErr(e);
    }
  }, [flashErr, flash]);

  // A new pack creates its instance midway: learn its id and show it in the lists right away.
  const createdId = job?.pack ? install?.instanceId ?? null : null;
  useEffect(() => {
    if (createdId && bindInstance(createdId)) void refreshInstances().catch(() => undefined);
  }, [createdId, bindInstance, refreshInstances]);

  /* backend events */
  useEffect(() => {
    const offProgress = ipc.onLaunchProgress((p) =>
      setLaunch((cur) => {
        // The bar never goes backwards while the same launch keeps downloading.
        const keep = cur.phase === "downloading" && p.phase === "downloading" && cur.instanceId === p.instanceId;
        const progress = keep ? Math.max(cur.progress, p.progress) : p.progress;
        return { phase: p.phase, instanceId: p.instanceId, progress, message: p.message, stage: p.stage };
      }),
    );
    const offInstall = ipc.onInstallProgress((p) =>
{
      // While an install runs in the background, events from anything else must not move its bar or its instance.
      // A server being started reports on its own card, not on the download bar.
      if (p.instanceId?.startsWith("server:")) return;
      const bg = jobRef.current;
      if (bg && (p.stage === "export" || (bg.instanceId && p.instanceId && p.instanceId !== bg.instanceId))) return;
      setInstall((cur) => (cur ? { ...p, progress: Math.max(cur.progress, p.progress) } : p));
    },
    );
    const offLog = ipc.onGameLog((l) => {
      logBuf.current.push(l);
      if (logTimer.current) return;
      logTimer.current = window.setTimeout(() => {
        const batch = logBuf.current;
        logBuf.current = [];
        logTimer.current = 0;
        setLogs((prev) => [...prev, ...batch].slice(-2000));
      }, 90);
    });
    const offJava = ipc.onJavaPrefetch((e) => {
      if (e.state === "installing") flash(tx(languageRef.current, `Installing Java ${e.major}\u2026 you can keep using the launcher.`, `Instalando Java ${e.major}\u2026 podés seguir usando el launcher.`));
      else if (e.state === "done") flash(tx(languageRef.current, `Java ${e.major} is ready.`, `Java ${e.major} está listo.`));
      else flash(tx(languageRef.current, `Could not install Java ${e.major}: ${e.message}`, `No se pudo instalar Java ${e.major}: ${e.message}`), "err");
    });
    // The Rust client reports its own install while a download job is open: feed the shared bar.
    const offRust = ipc.onRustInstallProgress((p) => {
      if (!jobRef.current) return;
      setInstall((cur) => ({
        instanceId: null,
        stage: "rust",
        progress: cur ? Math.max(cur.progress, p.progress) : p.progress,
        message: p.message,
      }));
    });
    const offExit = ipc.onGameExit((e) => {
      setLaunch({ phase: "idle" });
      ipc.listInstances().then(setInstances).catch(() => undefined);
      // A Rust client that ended badly says why: show that instead of "exited with code 1".
      const rustWhy = e.reason ? codeText(e.reason, e.detail ?? "", languageRef.current === "es") : null;
      if (e.reason && rustWhy) {
        setLaunchError({ instanceId: e.instanceId, message: rustWhy, code: e.reason, detail: e.detail, exitCode: e.code ?? undefined });
        flash(rustWhy, "err");
        return;
      }
      if (e.code !== null && e.code !== 0) {
        const fail = [...logsRef.current, ...logBuf.current]
          .reverse()
          .find((l) => l.line.startsWith("[launcher] Launch failed:"));
        const message = fail
          ? fail.line.replace("[launcher] Launch failed:", "").trim()
          : tx(languageRef.current, `The game exited with code ${e.code}.`, `El juego terminó con el código ${e.code}.`);
        setLaunchError({ instanceId: e.instanceId, message });
        flash(toastText(message), "err");
      }
    });
    return () => {
      offProgress();
      offInstall();
      offLog();
      offExit();
      offRust();
      offJava();
      window.clearTimeout(logTimer.current);
    };
  }, [flash]);

  /* settings side effects */
  useEffect(() => {
    prefs.saveSettings(settings);
    document.documentElement.style.setProperty("--blur", `${settings.blur}px`);
  }, [settings]);

  useEffect(() => {
    ipc
      .setGameSettings({ javaPath: settings.javaPath, jvmPreset: settings.jvmPreset, jvmFlags: settings.jvmFlags, autoBackup: settings.autoBackup })
      .catch((e) => flash(`Could not save Java settings. ${msg(e)}`, "err"));
  }, [settings.javaPath, settings.jvmPreset, settings.jvmFlags, settings.autoBackup, flash]);

  useEffect(() => {
    ipc.setLowPower(settings.lowPower).catch((e) => flash(`Could not save low power mode. ${msg(e)}`, "err"));
  }, [settings.lowPower, flash]);

  const select = useCallback((id: string) => setSelectedId(id), []);

  const setRam = useCallback((id: string, ramMb: number) => {
    setInstances((prev) => prev.map((i) => (i.id === id ? { ...i, ramMb } : i)));
    window.clearTimeout(ramTimer.current);
    ramTimer.current = window.setTimeout(() => {
      ipc.updateInstance(id, { ramMb }).catch(flashErr);
    }, 250);
  }, [flashErr]);

  const createInstance = useCallback(async (n: NewInstance) => {
    const created = await ipc.createInstance(n);
    setInstances((prev) => [...prev, created]);
    setSelectedId(created.id);
    flash(tx(languageRef.current, `${created.name} created`, `${created.name} creada`));
  }, [flash]);

  const updateInstance = useCallback(async (id: string, p: InstancePatch) => {
    const updated = await ipc.updateInstance(id, p);
    setInstances((prev) => prev.map((i) => (i.id === id ? updated : i)));
  }, []);

  const deleteInstance = useCallback(async (id: string) => {
    if (isInstalling(id)) return;
    await ipc.deleteInstance(id);
    dropQueued((j) => j.instanceId === id);
    setPending(id, []);
    setFailures(id, []);
    setInstances((prev) => {
      const next = prev.filter((i) => i.id !== id);
      setSelectedId((cur) => (cur === id ? next[0]?.id ?? null : cur));
      return next;
    });
    flash(tx(languageRef.current, "Instance deleted", "Instancia eliminada"));
  }, [flash, setPending, setFailures, isInstalling, dropQueued]);

  const clearRustError = useCallback(() => {
    setLaunchError((cur) => (cur?.code?.startsWith("rust_") && cur.code !== "rust_needs_litoral_account" ? null : cur));
  }, []);

  const play = useCallback(async (id: string, server?: string) => {
    if (isInstalling(id)) {
      flash(tx(languageRef.current, "This instance is still downloading.", "Esta instancia todavía se está descargando."), "err");
      return;
    }
    const online = server !== undefined || useLitoralRef.current;
    // Rust instances play only with a Litoral account: say so here, with the way out on the Play screen.
    if (!online && instancesRef.current.find((i) => i.id === id)?.runtime === "rust") {
      const es = languageRef.current === "es";
      // Signed in but playing as an offline user: say to switch, not to sign in again.
      const text = litoralRef.current
        ? tx(languageRef.current, "Switch to your Litoral account to play Rust instances.", "Cambiá a tu cuenta Litoral para jugar instancias Rust.")
        : codeText("rust_needs_litoral_account", "", es) ?? "";
      setView("play");
      setSelectedId(id);
      setLaunchError({ instanceId: id, message: text, code: "rust_needs_litoral_account" });
      flash(text, "err");
      return;
    }
    if (!online && !accountsRef.current.active) {
      const text = tx(languageRef.current, "Sign in or add a username first (bottom left).", "Iniciá sesión o agregá un usuario primero (abajo a la izquierda).");
      setView("play");
      setLaunchError({ instanceId: id, message: text });
      flash(text, "err");
      return;
    }
    // Every launch entry point lands on Play so preparation progress and status stay visible.
    setView("play");
    setSelectedId(id);
    setLaunchError(null);
    setLaunch({ phase: "verifying", instanceId: id, progress: 0, message: "Verifying files" });
    try {
      await ipc.play(id, accountsRef.current.active, online, server);
    } catch (e) {
      setLaunch({ phase: "idle" });
      const full = msg(e);
      setLaunchError({ instanceId: id, message: full, code: e instanceof AppError ? e.code : null });
      // Rejections never reach the game log on their own; keep the full text for the Console.
      const entry: GameLog = { line: `[launcher] Launch failed: ${full}`, level: "error", ts: Date.now() };
      const lines = [entry];
      // The raw backend text belongs to the Console, marked as such; the player reads the translated one.
      if (e instanceof AppError && e.code?.startsWith("rust_") && e.detail && e.detail.trim() && e.detail.trim() !== full) {
        lines.push({ line: `[launcher] ${tx(languageRef.current, "[technical detail]", "[detalle técnico]")} ${e.detail.trim()}`, level: "error", ts: Date.now() });
      }
      setLogs((prev) => [...prev, ...lines].slice(-2000));
      flash(toastText(full), "err");
    }
  }, [flash, isInstalling]);

  const kill = useCallback(async () => {
    try {
      await ipc.killGame();
    } catch (e) {
      flashErr(e);
    }
  }, [flashErr]);

  const clearLogs = useCallback(() => setLogs([]), []);

  const updateSettings = useCallback((p: Partial<AppSettings>) => {
    setSettings((s) => ({ ...s, ...p }));
  }, []);

  const setAccount = useCallback((name: string) => {
    setAccounts((a) => {
      const next = { ...a, active: name };
      prefs.saveAccounts(next);
      return next;
    });
  }, []);

  const chooseLitoral = useCallback((on: boolean) => {
    setUseLitoralPref(on);
    prefs.saveUseLitoral(on);
  }, []);

  /** The account is in: what was last seen of it paints while the server is asked again. */
  const adopt = useCallback((account: LitoralAccount) => {
    cache.setOwner(`${account.server}|${account.name}`);
    const skin = cache.skin();
    if (skin) skinImage(skin);
    setLitoralSkin(skin);
    setCommunities(cache.communities());
    setCommunityInvites(cache.invites());
    setLitoral(account);
  }, []);

  const signInLitoral = useCallback(async (server: string, username: string, password: string) => {
    const account = await ipc.litoralLogin(server, username, password);
    serverStore.clear();
    prefs.saveLitoralServer(server.trim());
    adopt(account);
    chooseLitoral(true);
  }, [adopt, chooseLitoral]);

  const signOutLitoral = useCallback(async () => {
    await ipc.litoralLogout();
    cache.setOwner(null);
    serverStore.clear();
    setLitoral(null);
    chooseLitoral(false);
  }, [chooseLitoral]);

  useEffect(() => {
    let alive = true;
    ipc.litoralStatus().then((a) => alive && a && adopt(a)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [adopt]);

  const openChat = useCallback((username: string) => {
    setChatPeer(username);
    setView("chat");
  }, []);
  const refreshUnread = useCallback(() => setUnreadTick((n) => n + 1), []);

  // A sanctioned account or a launcher that is too old stops asking; playing offline carries on.
  const { sanction, refusedBelow } = useServerState();
  const halted = sanction !== null || refusedBelow !== null;

  // New chat messages: checked every 20 s while signed in and visible (in the tray the app itself notifies).
  const unreadFirst = useRef(true);
  useEffect(() => {
    if (!litoral) {
      setUnreadBy({});
      setCommunities(null);
      setCommunityInvites([]);
      setInboxError(null);
      seenChat.current = {};
      unreadFirst.current = true;
      return;
    }
    if (halted) return;
    let alive = true;
    const check = () => {
      if (document.hidden) return;
      ipc.chatInbox().then(
        ({ unread: list, communities: groups, invites, server, passwordResetAt }) => {
          if (!alive) return;
          if (server) serverStore.status(server);
          serverStore.passwordReset(passwordResetAt ?? null);
          cache.putInbox(groups, invites);
          setCommunities(groups);
          setCommunityInvites(invites);
          setInboxError(null);
          setUnreadBy(Object.fromEntries(list.filter((u) => u.username !== openChatRef.current).map((u) => [u.username, u.count])));
          for (const u of list) {
            if (!unreadFirst.current && u.username !== openChatRef.current && u.lastId > (seenChat.current[u.username] ?? 0)) {
              flash(tx(languageRef.current, `New message from ${u.username}`, `Mensaje nuevo de ${u.username}`));
            }
            seenChat.current[u.username] = Math.max(seenChat.current[u.username] ?? 0, u.lastId);
          }
          for (const c of groups) {
            const key = `#${c.id}`;
            if (!unreadFirst.current && viewRef.current !== "communities" && !c.muted && c.unread > 0 && c.lastId > (seenChat.current[key] ?? 0)) {
              flash(tx(languageRef.current, `New messages in ${c.name}`, `Mensajes nuevos en ${c.name}`));
            }
            seenChat.current[key] = Math.max(seenChat.current[key] ?? 0, c.lastId);
          }
          unreadFirst.current = false;
        },
        // Only the communities screen has somewhere to say it.
        (e) => alive && setInboxError(toAppError(e)),
      );
    };
    check();
    const timer = window.setInterval(check, pollMs(20_000));
    document.addEventListener("visibilitychange", check);
    return () => { alive = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", check); };
  }, [litoral, flash, unreadTick, halted, lightMode]);

  /** Decoded before it is shown, and kept for the next start. */
  const keepSkin = useCallback((skin: string | null) => {
    cache.putSkin(skin);
    if (skin) skinImage(skin);
    setLitoralSkin(skin);
  }, []);
  const refreshSkin = useCallback(() => {
    ipc.litoralSkin().then(keepSkin, () => undefined);
  }, [keepSkin]);

  // The skin is set on the website, so look again when the account changes and whenever the window regains focus.
  useEffect(() => {
    if (!litoral) {
      setLitoralSkin(null);
      return;
    }
    let alive = true;
    let last = 0;
    const load = () => {
      if (Date.now() - last < 15_000) return;
      last = Date.now();
      ipc.litoralSkin().then((s) => alive && keepSkin(s), () => undefined);
    };
    load();
    const onFocus = () => document.visibilityState === "visible" && load();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      alive = false;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [litoral, keepSkin]);

  const addAccount = useCallback((name: string) => {
    const clean = name.trim();
    if (!clean) return;
    setAccounts((a) => {
      const next = { active: clean, list: a.list.includes(clean) ? a.list : [...a.list, clean] };
      prefs.saveAccounts(next);
      return next;
    });
  }, []);

  const refreshFriends = useCallback(async () => {
    const f = await ipc.friendsList();
    setFriends(f);
    return f;
  }, []);

  // Friends: refresh the list every minute and tell the server we are here every two, with what we are playing.
  const playingName = launch.phase === "running" ? instances.find((i) => i.id === launch.instanceId)?.name ?? null : null;
  useEffect(() => {
    if (!litoral) {
      setFriends(null);
      return;
    }
    if (halted) return;
    let alive = true;
    const pull = () => ipc.friendsList().then((f) => alive && setFriends(f), () => undefined);
    const pullIfVisible = () => !document.hidden && void pull();
    // Presence is never paused or stretched: the server calls us offline after 200 s, and the window is usually hidden while playing.
    const ping = () => ipc.friendsPresence("online", playingName ? `Jugando ${playingName}`.slice(0, 40) : null).catch(() => undefined);
    ping().then(pull);
    const a = window.setInterval(pullIfVisible, pollMs(60_000));
    const b = window.setInterval(ping, PRESENCE_MS);
    const onFocus = () => { if (document.visibilityState === "visible") { void ping(); void pull(); } };
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      alive = false;
      window.clearInterval(a);
      window.clearInterval(b);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [litoral, playingName, halted, lightMode]);

  const gameBusy = useCallback(
    (id: string) => launch.phase !== "idle" && launch.instanceId === id,
    [launch],
  );

  const selected = useMemo(
    () => instances.find((i) => i.id === selectedId) ?? null,
    [instances, selectedId],
  );

  const value = useMemo<LauncherCtx>(
    () => ({
      view, setView, instances, loading, error, reload, selectedId, selected, select, totalRamMb, setRam,
      createInstance, updateInstance, deleteInstance, launch, launchError, clearRustError, play, kill, logs, clearLogs,
      settings, updateSettings, accounts, setAccount, addAccount, litoral, litoralSkin, chatUnread, unreadBy, refreshUnread, communities, communityInvites, inboxError, chatPeer, openChat, refreshSkin, friends, refreshFriends, useLitoral, chooseLitoral, signInLitoral, signOutLitoral, toast, notify: flash, dismissToast, holdToast,
      refreshInstances, gameBusy, cfConnected, setCfConnected, install, resetInstall, job, queued, removeQueued, paused, togglePause, cancelJob, runInstall, failures, setFailures, pending, setPending, addPending,
    }),
    [view, instances, loading, error, reload, selectedId, selected, select, totalRamMb, setRam, createInstance,
      updateInstance, deleteInstance, launch, launchError, clearRustError, play, kill, logs, clearLogs, settings, updateSettings,
      accounts, setAccount, addAccount, litoral, litoralSkin, chatUnread, unreadBy, refreshUnread, communities, communityInvites, inboxError, chatPeer, openChat, refreshSkin, friends, refreshFriends, useLitoral, chooseLitoral, signInLitoral, signOutLitoral, toast, flash, dismissToast, holdToast, refreshInstances, gameBusy, cfConnected, install, resetInstall,
      pending, setPending, addPending, job, queued, removeQueued, paused, togglePause, cancelJob, runInstall, failures, setFailures],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
