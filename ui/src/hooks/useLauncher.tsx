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
import { ipc, prefs } from "../lib/ipc";
import type {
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
}

export type View = "play" | "instances" | "mods" | "friends" | "servers" | "settings" | "console";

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
  play: (id: string) => Promise<void>;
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
  /** Re-reads the instance list (mod counts, new instances from packs). */
  refreshInstances: () => Promise<Instance[]>;
  /** True while the game for this instance is starting or running (mods are locked). */
  gameBusy: (instanceId: string) => boolean;
  /** CurseForge key present (stored or env var); null until first checked. */
  cfConnected: boolean | null;
  setCfConnected: (v: boolean) => void;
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
  const [view, setView] = useState<View>("play");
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
  const [litoralSkin, setLitoralSkin] = useState<string | null>(null);
  const [chatUnread, setChatUnread] = useState(0);
  const seenChat = useRef<Record<string, number>>({});
  const [friends, setFriends] = useState<FriendsState | null>(null);
  const [useLitoralPref, setUseLitoralPref] = useState<boolean>(() => prefs.loadUseLitoral());
  const [toast, setToast] = useState<Toast | null>(null);
  const [launchError, setLaunchError] = useState<LaunchError | null>(null);
  const [bootTick, setBootTick] = useState(0);
  const [cfConnected, setCfConnected] = useState<boolean | null>(null);
  const [install, setInstall] = useState<InstallProgress | null>(null);
  const [pending, setPendingState] = useState<Record<string, BlockedFile[]>>(loadPending);

  const toastTimer = useRef<number>(0);
  const logBuf = useRef<GameLog[]>([]);
  const logTimer = useRef<number>(0);
  const ramTimer = useRef<number>(0);
  const logsRef = useRef<GameLog[]>([]);
  logsRef.current = logs;
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  // Only honour the choice while an account is actually signed in.
  const useLitoral = useLitoralPref && litoral !== null;
  const useLitoralRef = useRef(useLitoral);
  useLitoralRef.current = useLitoral;

  const flash = useCallback((text: string, tone: Toast["tone"] = "ok") => {
    setToast({ text, tone });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), tone === "err" ? 8000 : 3200);
  }, []);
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

  const resetInstall = useCallback(() => setInstall(null), []);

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
      setInstall((cur) => (cur ? { ...p, progress: Math.max(cur.progress, p.progress) } : p)),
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
      if (e.state === "installing") flash(`Installing Java ${e.major}\u2026 you can keep using the launcher.`);
      else if (e.state === "done") flash(`Java ${e.major} is ready.`);
      else flash(`Could not install Java ${e.major}: ${e.message}`, "err");
    });
    const offExit = ipc.onGameExit((e) => {
      setLaunch({ phase: "idle" });
      ipc.listInstances().then(setInstances).catch(() => undefined);
      if (e.code !== null && e.code !== 0) {
        const fail = [...logsRef.current, ...logBuf.current]
          .reverse()
          .find((l) => l.line.startsWith("[launcher] Launch failed:"));
        const message = fail
          ? fail.line.replace("[launcher] Launch failed:", "").trim()
          : `The game exited with code ${e.code}.`;
        setLaunchError({ instanceId: e.instanceId, message });
        flash(toastText(message), "err");
      }
    });
    return () => {
      offProgress();
      offInstall();
      offLog();
      offExit();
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
    flash(`${created.name} created`);
  }, [flash]);

  const updateInstance = useCallback(async (id: string, p: InstancePatch) => {
    const updated = await ipc.updateInstance(id, p);
    setInstances((prev) => prev.map((i) => (i.id === id ? updated : i)));
  }, []);

  const deleteInstance = useCallback(async (id: string) => {
    await ipc.deleteInstance(id);
    setPending(id, []);
    setInstances((prev) => {
      const next = prev.filter((i) => i.id !== id);
      setSelectedId((cur) => (cur === id ? next[0]?.id ?? null : cur));
      return next;
    });
    flash("Instance deleted");
  }, [flash, setPending]);

  const play = useCallback(async (id: string) => {
    if (!useLitoralRef.current && !accountsRef.current.active) {
      const text = "Sign in or add a username first (bottom left).";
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
      await ipc.play(id, accountsRef.current.active, useLitoralRef.current);
    } catch (e) {
      setLaunch({ phase: "idle" });
      const full = msg(e);
      setLaunchError({ instanceId: id, message: full });
      // Rejections never reach the game log on their own; keep the full text for the Console.
      const entry: GameLog = { line: `[launcher] Launch failed: ${full}`, level: "error", ts: Date.now() };
      setLogs((prev) => [...prev, entry].slice(-2000));
      flash(toastText(full), "err");
    }
  }, [flash]);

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

  const signInLitoral = useCallback(async (server: string, username: string, password: string) => {
    const account = await ipc.litoralLogin(server, username, password);
    prefs.saveLitoralServer(server.trim());
    setLitoral(account);
    chooseLitoral(true);
  }, [chooseLitoral]);

  const signOutLitoral = useCallback(async () => {
    await ipc.litoralLogout();
    setLitoral(null);
    chooseLitoral(false);
  }, [chooseLitoral]);

  useEffect(() => {
    let alive = true;
    ipc.litoralStatus().then((a) => alive && setLitoral(a)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  // New chat messages: checked every 20 s while signed in, with a toast when a friend writes something new.
  useEffect(() => {
    if (!litoral) {
      setChatUnread(0);
      seenChat.current = {};
      return;
    }
    let alive = true;
    let first = true;
    const check = () =>
      ipc.chatUnread().then(
        (list) => {
          if (!alive) return;
          setChatUnread(list.reduce((n, u) => n + u.count, 0));
          if (!first) {
            for (const u of list) {
              if (u.lastId > (seenChat.current[u.username] ?? 0)) flash(`${u.username}: ${u.count === 1 ? "1 new message" : `${u.count} new messages`}`);
            }
          }
          for (const u of list) seenChat.current[u.username] = Math.max(seenChat.current[u.username] ?? 0, u.lastId);
          first = false;
        },
        () => undefined,
      );
    void check();
    const timer = window.setInterval(check, 20_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [litoral, flash]);

  const refreshSkin = useCallback(() => {
    ipc.litoralSkin().then(setLitoralSkin, () => undefined);
  }, []);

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
      ipc.litoralSkin().then((s) => alive && setLitoralSkin(s), () => undefined);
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
  }, [litoral]);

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
    let alive = true;
    const pull = () => ipc.friendsList().then((f) => alive && setFriends(f), () => undefined);
    const ping = () => ipc.friendsPresence("online", playingName ? `Jugando ${playingName}`.slice(0, 40) : null).catch(() => undefined);
    ping().then(pull);
    const a = window.setInterval(pull, 60_000);
    const b = window.setInterval(ping, 120_000);
    const onFocus = () => document.visibilityState === "visible" && pull();
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      alive = false;
      window.clearInterval(a);
      window.clearInterval(b);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [litoral, playingName]);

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
      createInstance, updateInstance, deleteInstance, launch, launchError, play, kill, logs, clearLogs,
      settings, updateSettings, accounts, setAccount, addAccount, litoral, litoralSkin, chatUnread, refreshSkin, friends, refreshFriends, useLitoral, chooseLitoral, signInLitoral, signOutLitoral, toast, notify: flash,
      refreshInstances, gameBusy, cfConnected, setCfConnected, install, resetInstall, pending, setPending, addPending,
    }),
    [view, instances, loading, error, reload, selectedId, selected, select, totalRamMb, setRam, createInstance,
      updateInstance, deleteInstance, launch, launchError, play, kill, logs, clearLogs, settings, updateSettings,
      accounts, setAccount, addAccount, litoral, litoralSkin, chatUnread, refreshSkin, friends, refreshFriends, useLitoral, chooseLitoral, signInLitoral, signOutLitoral, toast, flash, refreshInstances, gameBusy, cfConnected, install, resetInstall,
      pending, setPending, addPending],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
