/**
 * IPC adapter.
 * Inside Tauri every call goes through `invoke` / `listen`.
 * In a plain browser (`npm run dev`) the same API is served by typed mocks,
 * so the whole UI can be reviewed without the Rust side.
 */
import { createMockShared } from "./mockShared";
import type { SharedChoice, SharedJoined, SharedList, SharedPreview, SharedProgress, SharedTransfer } from "./types";
import { createMockCf } from "./mockCf";
import { createMockImport } from "./mockImport";
import { createMockRust } from "./mockRust";
import { createMockReport } from "./mockReport";
import { mockScreenshots } from "./mockScreenshots";
import { createMockInvites } from "./mockInvites";
import { mockChat } from "./mockChat";
import { mockCommunities } from "./mockCommunities";
import { mockFlags, mockNews, mockRefusal, mockStatus } from "./mockServer";
import { refusalText, serverStore } from "./server";
import { codeText, splitCode } from "./errorText";
import { mockCalls } from "./mockCalls";
import { mockVoice } from "./mockVoice";
import { mockControl } from "./mockControl";
import { mockDiagnosis, mockRamAdvice } from "./mockHelp";
import { mockSkin } from "./mockSkin";
import { mockPanel } from "./mockServerPanel";
import { MODDED_STEPS, START_STEPS, VANILLA_STEPS, serverInstall } from "./mockServerInstall";
import { createMockUpdates } from "./mockUpdates";
import { createMockServerExtras, latestBuild } from "./mockServerExtras";
import type { CrashFix, FixResult, ServerPlugin, ServerSchedule, ServerScheduleView, ServerSoftware, SoftwareBuild, SoftwareUpdate } from "./types";
import type {
  UiSnapshot,
  CallPoll,
  CallSignalKind,
  RelayPass,
  Escalation,
  Accounts,
  AppSettings,
  CfFile,
  CfKind,
  CfSearchParams,
  CfSearchResult,
  GameExit,
  GameLog,
  ImportPreview,
  ImportResult,
  ImportScan,
  Screenshot,
  InstallProgress,
  ExportSummary,
  NewServerParams,
  ServerInfo,
  ServerLog,
  ServerStateEvent,
  ServerStats,
  PlayerAction,
  SyncReport,
  InstalledMod,
  ModBackup,
  ModUpdate,
  ModUpdateResult,
  AccessSaved,
  MrUpdateResult,
  Orphan,
  PackStatus,
  PackUpdateResult,
  Instance,
  InstancePatch,
  JvmPreset,
  LaunchProgress,
  FriendsState,
  GameInvite,
  JoinCheck,
  JoinManifest,
  JoinPrepared,
  LitoralAccount,
  Loader,
  LoaderVersion,
  ManualImportResult,
  ModInstallResult,
  ModpackInstallResult,
  NewInstance,
  PerfProfile,
  PerfRec,
  ChannelPage,
  ChatPage,
  CommunityAction,
  CommunityDetail,
  CommunityResult,
  Inbox,
  ChatUpload,
  MrInstallOut,
  MrInstalledMod,
  MrProject,
  MrSearchResult,
  MrVersion,
  RecipeBuild,
  ServerAccess,
  RecipeInstall,
  SharedInstance,
  SkinInfo,
  WorldBackup,
  JavaPrefetch,
  CrashReport,
  FriendInviteInfo,
  FriendInviteRedeemed,
  NewFriendInvite,
  SentFriendInvite,
  RamAdvice,
  TargetKind,
  RustCatalog,
  RustInstallProgress,
  RustInstallStatus,
  RustVersion,
  ReportPreview,
  ReportPreviewArgs,
  ReportReceipt,
  ReportSectionName,
  ReportSendArgs,
} from "./types";

export interface GameSettingsPayload {
  javaPath: string;
  jvmPreset: JvmPreset;
  jvmFlags: string;
  autoBackup: boolean;
}

export type Unlisten = () => void;

/** Backend errors arrive as `<code>: <message>`; the code is stable, the message is for humans. */
export class AppError extends Error {
  constructor(message: string, readonly code: string | null, /** What the backend said, untranslated: for the Console only. */ readonly detail?: string) {
    super(message);
    this.name = "AppError";
  }
}

/** The player pressed Cancel (or removed a waiting download): not an error to report. */
export const isCancelled = (e: unknown): boolean => toAppError(e).code === "cancelled";

const COPY: Record<string, string> = {
  cancelled: "Download cancelled.",
  java_not_found: "Java executable not found",
  java_invalid: "That file is not a working Java",
  curseforge_key_missing: "Add your CurseForge API key in Settings to use the catalog.",
  curseforge_key_invalid: "CurseForge rejected that API key. Check that you copied all of it.",
  curseforge_unavailable: "CurseForge is not reachable right now. Check your connection and try again.",
  curseforge_no_compatible_file: "No file matches this instance's Minecraft version and loader.",
  curseforge_no_files: "This project has no downloadable files.",
  curseforge_pack_blocked: "The author does not allow third-party launchers to install this pack. Get it from its CurseForge page instead.",
  curseforge_vanilla_instance: "Vanilla instances have no mod loader. Edit the instance and choose Fabric, Quilt, Forge or NeoForge first.",
};

export function toAppError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  const raw = e instanceof Error ? e.message : String(e);
  const m = splitCode(raw);
  if (m) {
    const http = /^curseforge_http_(\d{3})$/.exec(m.code);
    if (http) return new AppError(`CurseForge answered with an error (${http[1]}). Try again in a moment.`, m.code);
    const es = window.localStorage.getItem("mcl.language.v1") === "es";
    return new AppError(refusalText(m.code, m.detail, es) ?? codeText(m.code, m.detail, es) ?? COPY[m.code] ?? (m.detail || m.code), m.code, m.detail);
  }
  return new AppError(raw, null);
}

/** Network (`\\host`, `//host`, `/\host`) and device (`\\?\`, `\\.\`, `\??\`) paths, which the real backend refuses before touching the disk. */
const isNetworkPath = (p: string): boolean => /^[\\/]{2}/.test(p.trim()) || /^\\\?\?\\/.test(p.trim());

export const isTauri = (): boolean =>
  typeof window !== "undefined" &&
  ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);

/* ------------------------------------------------------------------ */
/* Presets                                                             */
/* ------------------------------------------------------------------ */

export const JVM_PRESETS: Record<Exclude<JvmPreset, "custom">, string> = {
  aikar: [
    "-XX:+UseG1GC",
    "-XX:+ParallelRefProcEnabled",
    "-XX:MaxGCPauseMillis=200",
    "-XX:+UnlockExperimentalVMOptions",
    "-XX:+DisableExplicitGC",
    "-XX:+AlwaysPreTouch",
    "-XX:G1NewSizePercent=30",
    "-XX:G1MaxNewSizePercent=40",
    "-XX:G1HeapRegionSize=8M",
    "-XX:G1ReservePercent=20",
    "-XX:G1HeapWastePercent=5",
    "-XX:G1MixedGCCountTarget=4",
    "-XX:InitiatingHeapOccupancyPercent=15",
    "-XX:G1MixedGCLiveThresholdPercent=90",
    "-XX:G1RSetUpdatingPauseTimePercent=5",
    "-XX:SurvivorRatio=32",
    "-XX:+PerfDisableSharedMem",
    "-XX:MaxTenuringThreshold=1",
  ].join(" "),
  zgc: [
    "-XX:+UseZGC",
    "-XX:+ZGenerational",
    "-XX:+DisableExplicitGC",
    "-XX:+AlwaysPreTouch",
    "-XX:+PerfDisableSharedMem",
  ].join(" "),
};

export const FALLBACK_VERSIONS = ["1.21.4", "1.21.1", "1.20.4", "1.20.1", "1.19.2", "1.18.2", "1.16.5", "1.12.2"];

export const DEFAULT_SETTINGS: AppSettings = {
  instancesDir: "C:\\Users\\Player\\AppData\\Roaming\\LitoralLauncher\\instances",
  javaPath: "",
  jvmPreset: "aikar",
  jvmFlags: JVM_PRESETS.aikar,
  blur: 28,
  lowPower: true,
  autoUpdate: true,
  autoBackup: true,
  closeToTray: true,
  serverNotifications: true,
};

/* ------------------------------------------------------------------ */
/* Tiny emitter used by the mock backend                               */
/* ------------------------------------------------------------------ */

type Handler<T> = (payload: T) => void;
class Emitter {
  private map = new Map<string, Set<Handler<never>>>();
  on<T>(event: string, cb: Handler<T>): Unlisten {
    const set = this.map.get(event) ?? new Set();
    set.add(cb as Handler<never>);
    this.map.set(event, set);
    return () => set.delete(cb as Handler<never>);
  }
  emit<T>(event: string, payload: T): void {
    this.map.get(event)?.forEach((cb) => (cb as Handler<T>)(payload));
  }
}

/* ------------------------------------------------------------------ */
/* Mock backend                                                        */
/* ------------------------------------------------------------------ */

const DAY = 86_400_000;
const mockBus = new Emitter();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let mockInstances: Instance[] = [
  {
    id: "atm10",
    name: "ATM10",
    fullName: "All the Mods 10",
    mcVersion: "1.21.1",
    loader: "neoforge",
    loaderVersion: null,
    modCount: 458,
    playtimeMin: 142 * 60 + 18,
    lastPlayedAt: Date.now() - DAY,
    ramMb: 12 * 1024,
    scene: "atm",
  },
  {
    id: "bmc5",
    name: "BMC5",
    fullName: "Better Minecraft 5",
    mcVersion: "1.21.1",
    loader: "neoforge",
    loaderVersion: null,
    modCount: 240,
    playtimeMin: 38 * 60,
    lastPlayedAt: Date.now() - 4 * DAY,
    ramMb: 8 * 1024,
    scene: "forest",
  },
  {
    id: "prominence2",
    name: "Prominence II",
    fullName: "Prominence II RPG",
    mcVersion: "1.20.1",
    loader: "fabric",
    loaderVersion: "0.16.10",
    modCount: 312,
    playtimeMin: 61 * 60 + 40,
    lastPlayedAt: Date.now() - 9 * DAY,
    ramMb: 8 * 1024,
    scene: "castle",
  },
  {
    id: "createplus",
    name: "Create+",
    fullName: "Create Plus",
    mcVersion: "1.20.1",
    loader: "forge",
    loaderVersion: null,
    modCount: 185,
    playtimeMin: 12 * 60 + 5,
    lastPlayedAt: null,
    ramMb: 6 * 1024,
    scene: "gear",
  },
];

let mockTimers: number[] = [];
let mockRunning: string | null = null;
let mockLogs: GameLog[] = [
  { line: "[launcher] Core ready.", level: "info", ts: Date.now() },
];

const clearMockTimers = () => {
  mockTimers.forEach((t) => window.clearTimeout(t));
  mockTimers = [];
};

/** The Litoral account the mock is signed in with (the Play call carries no username for it). */
const mockLitoralName = (): string => {
  try {
    const raw = window.sessionStorage.getItem("mockLitoral");
    return raw ? (JSON.parse(raw) as { name?: string }).name ?? "" : "";
  } catch {
    return "";
  }
};
const pushLog = (line: string, level: GameLog["level"] = "info") => {
  const entry: GameLog = { line, level, ts: Date.now() };
  mockLogs = [...mockLogs.slice(-1999), entry];
  mockBus.emit("game-log", entry);
};

const MOCK_GAME_LINES: Array<[string, GameLog["level"]]> = [
  ["[main/INFO] [cpw.mods.modlauncher.Launcher/MODLAUNCHER]: ModLauncher running: args [--launchTarget, forgeclient]", "info"],
  ["[main/INFO] [net.neoforged.fml.loading.FileUtils/]: Found 458 mod files", "info"],
  ["[main/WARN] [net.neoforged.fml.loading.moddiscovery.ModDiscoverer/SCAN]: Mod file jei-1.21.1.jar has a non-standard version", "warn"],
  ["[main/INFO] [net.neoforged.fml.loading.ImmediateWindowHandler/]: Loading ImmediateWindowProvider fmlearlywindow", "info"],
  ["[Render thread/INFO] [net.minecraft.client.Minecraft/]: Setting user: Pedvisuals__", "info"],
  ["[Render thread/INFO] [com.mojang.blaze3d.systems.RenderSystem/]: Backend library: LWJGL version 3.3.3", "info"],
  ["[Worker-Main-3/WARN] [net.minecraft.server.packs.resources.ResourceManager/]: Missing sound for event: minecraft:item.goat_horn.play", "warn"],
  ["[modloading-worker-0/ERROR] [mixin/]: Mixin apply failed examplemod.mixins.json:ClientMixin -> net.minecraft.client.Gui", "error"],
  ["[Render thread/INFO] [net.minecraft.client.sounds.SoundEngine/SOUNDS]: OpenAL initialized on device Default", "info"],
  ["[Render thread/INFO] [net.minecraft.client.Minecraft/]: Reloading ResourceManager", "info"],
  ["[Render thread/INFO] [net.minecraft.client.gui.screens.TitleScreen/]: Title screen ready", "info"],
];

/** Dev-only: `window.__mockFail = { play: "msg" }` makes a mock call reject, to review error states. */
function devFail(cmd: string): void {
  if (!import.meta.env.DEV) return;
  const w = window as unknown as { __mockFail?: Record<string, string> };
  let m = w.__mockFail?.[cmd];
  if (!m) {
    try {
      m = (JSON.parse(window.sessionStorage.getItem("mockFail") ?? "{}") as Record<string, string>)[cmd];
    } catch {
      /* ignore */
    }
  }
  if (m) throw new Error(m);
}

const mockDelay = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

/** Plausible loader builds per loader + MC version; empty = not supported for that MC. */
function mockLoaderVersions(loader: Loader, mc: string): LoaderVersion[] {
  const [, minor = "0", patch = "0"] = /^1\.(\d+)(?:\.(\d+))?/.exec(mc) ?? [];
  const m = Number(minor);
  const p = Number(patch || 0);
  // Fabric and Quilt publish builds from Minecraft 1.14 on (their meta APIs list nothing older).
  if ((loader === "quilt" || loader === "fabric") && m < 14) return [];
  if (loader === "quilt") {
    return ["0.27.1", "0.26.4", "0.26.0"].map((version) => ({ version, stable: true }));
  }
  if (loader === "fabric") {
    return ["0.16.14", "0.16.10", "0.16.9", "0.15.11", "0.15.7"].map((version) => ({ version, stable: true }));
  }
  if (loader === "neoforge") {
    if (m < 20 || (m === 20 && p < 1)) return [];
    if (m === 20) return ["47.1.106", "47.1.84", "47.1.3"].map((v) => ({ version: `1.20.1-${v}`, stable: true }));
    const base = `${m}.${p}`;
    return [
      { version: `${base}.200-beta`, stable: false },
      { version: `${base}.172`, stable: true },
      { version: `${base}.171`, stable: true },
      { version: `${base}.160`, stable: true },
    ];
  }
  if (loader === "forge") {
    if (m < 12) return [];
    return ["52.0.40", "52.0.29", "52.0.1", "51.0.33"].map((v) => ({ version: `${mc}-${v}`, stable: true }));
  }
  return [];
}

const mockCf = createMockCf({
  emit: (event, payload) => mockBus.emit<InstallProgress>(event, payload),
  getInstances: () => mockInstances,
  setInstances: (list) => {
    mockInstances = list;
  },
  isRunning: (id) => mockRunning === id,
  devFail,
  delay: mockDelay,
  step: mockControl.step,
  beginInstall: mockControl.begin,
});

const mockImport = createMockImport({
  delay: mockDelay,
  emit: (progress) => mockBus.emit<InstallProgress>("install-progress", progress),
  add: (instance) => {
    mockInstances = [instance, ...mockInstances];
  },
  begin: () => {
    mockControl.begin();
    return mockControl.step;
  },
});

let mockLastUser = "";
const mockReport = createMockReport({ delay: mockDelay, names: () => {
    let known: string[] = [];
    try { const a = prefs.loadAccounts(); known = [a.active, ...a.list]; } catch { /* no accounts yet */ }
    return [...mockInstances.map((i) => i.name), mockLitoralName(), mockLastUser, ...known].filter(Boolean);
  },
  runtimeOf: (id) => mockInstances.find((i) => i.id === id)?.runtime ?? "java",
});

const mockRust = createMockRust({
  delay: mockDelay,
  emit: (event, payload) => mockBus.emit<RustInstallProgress>(event, payload),
  begin: () => {
    mockControl.begin();
    return mockControl.step;
  },
});

/** `sessionStorage.mockLan = "25565"` makes the mock game open its world to LAN. */
let mockLanPort: number | null = null;
function setMockLanPort(port: number | null): void {
  mockLanPort = port;
  mockBus.emit<number | null>("lan-port", port);
}

const mockUpdates = createMockUpdates({
  devFail,
  delay: mockDelay,
  progress: (instanceId, progress, message) => mockBus.emit<InstallProgress>("install-progress", { instanceId, stage: "update", progress, message }),
});

/** Set `sessionStorage.mockTunnelKey` to preview a rejected playit key once. */
function mockRejectedKey(): void {
  if (!window.sessionStorage.getItem("mockTunnelKey")) return;
  window.sessionStorage.removeItem("mockTunnelKey");
  throw new Error("tunnel_invalid_key: playit.gg no longer accepts the saved link.");
}

const mockServerInstall = (steps: typeof VANILLA_STEPS, instanceId: string | null) =>
  serverInstall(steps, mockDelay, (progress) => mockBus.emit<InstallProgress>("install-progress", { instanceId, ...progress }));

let mockFriends: FriendsState = {
  friends: [
    { username: "Alex_Lit", online: true, status: "online", activity: "Jugando ATM10", joinable: true, lastSeen: null, skin: mockSkin() },
    { username: "Sami", online: true, status: "away", activity: null, lastSeen: null },
    { username: "Nico_77", online: false, status: "offline", activity: null, lastSeen: Math.floor(Date.now() / 1000) - 7200 },
  ],
  incoming: [{ id: 41, username: "Zoe_Craft", createdAt: Math.floor(Date.now() / 1000) - 600 }],
  outgoing: [{ id: 42, username: "Mateo", createdAt: Math.floor(Date.now() / 1000) - 3600 }],
};

/** Browser review: `sessionStorage.mockKeeper = "resumed" | "lost"` starts with a server that kept running. */
function seedMockServers(): ServerInfo[] {
  const seed = import.meta.env.DEV && typeof window !== "undefined" ? window.sessionStorage.getItem("mockKeeper") : null;
  if (seed !== "resumed" && seed !== "lost") return [];
  return [{ id: "srv-kept", name: "Amigos", mcVersion: "1.21.1", ramMb: 4096, port: 25565, litoralOnly: true, maxPlayers: 20, status: "running", address: null, backupHours: 3, loader: "vanilla", skippedMods: [], sourceInstanceId: null, pendingMods: [], autoRestart: true, resumed: true, consoleLost: seed === "lost" }];
}
const MOCK_SERVERS_KEY = "mockServersCreated";
const MOCK_RAN_KEY = "mockServersRan";
function readSession<T>(key: string, fallback: T): T {
  try {
    const raw = typeof window === "undefined" ? null : window.sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeSession(key: string, value: unknown): void {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable: the preview just forgets it on reload */
  }
}
/** Servers made in the preview survive a reload (stopped, as they would after closing the app). */
let mockServers: ServerInfo[] = [
  ...seedMockServers(),
  ...readSession<ServerInfo[]>(MOCK_SERVERS_KEY, []).map((s) => ({ ...s, status: "stopped" as const, address: null })),
];
/** Servers that were started at least once: only they have a world and logs. */
const mockServerRan = new Set<string>(["srv-kept", ...readSession<string[]>(MOCK_RAN_KEY, [])]);
function saveMockServers(): void {
  writeSession(MOCK_SERVERS_KEY, mockServers.filter((s) => s.id !== "srv-kept"));
  writeSession(MOCK_RAN_KEY, [...mockServerRan]);
}
let mockSpanish = false;
const mockBackups: WorldBackup[] = [
  { id: "1700000000000", world: "Mi mundo", reason: "auto", created: 1700000000, size: 21_300_000 },
];
const mockBackendServerStop = async (id: string): Promise<void> => {
  const s = mockServers.find((x) => x.id === id);
  if (s) s.status = "stopped";
  mockBus.emit<ServerStateEvent>("server-state", { serverId: id, status: "stopped", exitCode: null });
};

/** Push-to-talk in the browser: the key only counts while this page has the focus. */
let mockPttKey: string | null = null;
for (const type of ["keydown", "keyup"] as const) {
  if (typeof window === "undefined") break;
  window.addEventListener(type, (e) => {
    if (e.code === mockPttKey && !e.repeat) mockBus.emit<boolean>("ptt", type === "keydown");
  });
}

const mockShared = createMockShared(() => mockServers);

const mockBackend = {
  sharedList: () => mockShared.list(),
  sharedPreview: (id: string) => mockShared.preview(id),
  sharedShare: (id: string, username: string) => mockShared.share(id, username),
  sharedSync: (id: string) => mockShared.sync(id),
  sharedResolve: (id: string, choice: SharedChoice) => mockShared.resolve(id, choice),
  sharedJoin: (sharedId: string, acceptEula: boolean) => mockShared.join(sharedId, acceptEula),
  sharedRemoveMember: (sharedId: string, username: string) => mockShared.removeMember(sharedId, username),
  sharedStop: (id: string) => mockShared.stop(id),
  callPoll: (after: number) => mockCalls.poll(after),
  callStart: (username: string) => mockCalls.start(username),
  callAccept: (id: number) => mockCalls.accept(id),
  callLeave: (id: number) => mockCalls.leave(id),
  callSignal: (id: number, to: string, kind: CallSignalKind, sdp: string) => mockCalls.signal(id, to, kind, sdp),
  callEscalate: async (_id: number): Promise<Escalation> => "none",
  callToken: async (_id: number): Promise<RelayPass> => { throw new Error("relay_unavailable: no relay in the preview"); },
  voiceJoin: (channel: number) => mockVoice.join(channel),
  voiceLeave: (channel: number) => mockVoice.leave(channel),
  voicePoll: (channel: number, after: number) => mockVoice.poll(channel, after),
  voiceSignal: (channel: number, to: string, kind: CallSignalKind, sdp: string) => mockVoice.signal(channel, to, kind, sdp),
  voiceEscalate: async (_channel: number): Promise<Escalation> => "none",
  voiceToken: async (_channel: number): Promise<RelayPass> => { throw new Error("relay_unavailable: no relay in the preview"); },
  callSetActive: async (_active: boolean): Promise<void> => undefined,
  callAnnounce: async (_from: string): Promise<void> => undefined,
  callPttKey: async (key: string | null): Promise<void> => {
    mockPttKey = key;
  },
  listLoaderVersions: async (loader: Loader, mc: string): Promise<LoaderVersion[]> => {
    await mockDelay(700);
    devFail("listLoaderVersions");
    return mockLoaderVersions(loader, mc);
  },
  listInstances: async (): Promise<Instance[]> => {
    devFail("listInstances");
    return structuredClone(mockInstances);
  },
  createInstance: async (n: NewInstance): Promise<Instance> => {
    await mockDelay(350);
    devFail("createInstance");
    const inst: Instance = {
      id: `${n.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "instance"}-${Math.random().toString(36).slice(2, 6)}`,
      name: n.name,
      fullName: n.name,
      mcVersion: n.mcVersion,
      loader: n.loader,
      loaderVersion: n.loader === "vanilla" ? null : n.loaderVersion || null,
      modCount: 0,
      playtimeMin: 0,
      lastPlayedAt: null,
      ramMb: n.ramMb,
      scene: n.loader === "vanilla" ? "forest" : n.loader === "fabric" || n.loader === "quilt" ? "castle" : n.loader === "forge" ? "gear" : "atm",
      runtime: n.runtime ?? "java",
      rustClient: n.runtime === "rust" ? n.rustClient ?? null : null,
    };
    if (n.runtime === "rust") {
      if (!n.rustClient) throw new Error("rust_unknown_client: pick the Rust client to use");
      const listed = (await mockRust.listVersions(n.rustClient)).some((v) => v.mc === n.mcVersion);
      if (!listed) throw new Error(`rust_version_unavailable: Litoral Rust Client has no build for Minecraft ${n.mcVersion}`);
      inst.loader = "vanilla";
      inst.loaderVersion = null;
      inst.scene = "forest";
    }
    mockInstances = [...mockInstances, inst];
    return structuredClone(inst);
  },
  deleteInstance: async (id: string): Promise<void> => {
    devFail("deleteInstance");
    mockInstances = mockInstances.filter((i) => i.id !== id);
  },
  updateInstance: async (id: string, patch: InstancePatch): Promise<Instance> => {
    devFail("updateInstance");
    let updated: Instance | undefined;
    mockInstances = mockInstances.map((i) => {
      if (i.id !== id) return i;
      const { loaderVersion, ...rest } = patch;
      const loader = rest.loader ?? i.loader;
      const pin = loaderVersion !== undefined ? loaderVersion || null : rest.loader || rest.mcVersion ? null : i.loaderVersion;
      updated = { ...i, ...rest, loaderVersion: loader === "vanilla" ? null : pin, fullName: patch.name && i.fullName === i.name ? patch.name : i.fullName };
      return updated;
    });
    if (!updated) throw new Error(`Instance ${id} not found`);
    return structuredClone(updated);
  },
  systemRamMb: async (): Promise<number> => 16 * 1024,
  play: async (instanceId: string, username: string, online?: boolean, server?: string): Promise<void> => {
    if (mockRunning) throw new Error("A game is already running");
    devFail("play");
    const inst = mockInstances.find((i) => i.id === instanceId);
    if (!inst) throw new Error(`Instance ${instanceId} not found`);
    if (inst.runtime === "rust" && !online) throw new Error("rust_needs_litoral_account: Rust instances require a Litoral account");
    if (inst.runtime === "rust") {
      const refusal = mockRust.startError();
      if (refusal) {
    await new Promise((r) => window.setTimeout(r, 600));
        throw new Error(refusal);
      }
    }
    mockRunning = instanceId;
    mockLastUser = username;
    if (server) pushLog(`[launcher] Joining ${server}`, "info");
    const at = (ms: number, fn: () => void) => mockTimers.push(window.setTimeout(fn, ms));
    const prog = (phase: LaunchProgress["phase"], progress: number, message: string) =>
      mockBus.emit<LaunchProgress>("launch-progress", { instanceId, phase, progress, message });

    if (inst.runtime === "rust") {
      // The Rust client has its own phases and log: no Java, no loader, no mods.
      const stage = (phase: LaunchProgress["phase"], progress: number, message: string, st: string) =>
        mockBus.emit<LaunchProgress>("launch-progress", { instanceId, phase, progress, message, stage: st });
      pushLog(`[launcher] Preparing ${inst.name} (${inst.mcVersion}) with the Rust client`);
      stage("verifying", 0, "Signing in", "rust-account");
      const who = mockLitoralName() || username || "Player";
      const failure = mockRust.exitReason();
      at(300, () => pushLog(`[launcher] Signed in as ${who} (Litoral account)`));
      at(500, () => stage("verifying", 0, "Verifying the Rust client", "rust-client"));
      at(1200, () => {
        const note = "First start: the client downloads the game resources from Mojang. This can take a few minutes and a window may stay empty meanwhile.";
        pushLog(`[launcher] ${note}`);
        stage("launching", 1, note, "rust-first-start");
      });
      at(1800, () => {
        pushLog(`[launcher] Launching ${inst.name} (${inst.mcVersion}) with Litoral Rust Client`);
        stage("running", 1, "Running", "rust-start");
        const lan = Number(window.sessionStorage.getItem("mockLan"));
        if (lan) at(1500, () => setMockLanPort(lan));
        if (failure) {
          // A client that dies: its own error lines, then the exit with a non-zero code.
          const fail = mockRust.failureLines(failure);
          fail.forEach((l, idx) => at(idx * 450, () => pushLog(l, "error")));
          at(fail.length * 450 + 2000, () => {
            const code = mockRust.exitCode(failure);
            pushLog(`[launcher] Game exited with code ${code > 255 ? `0x${code.toString(16).toUpperCase()}` : code}`, "error");
            mockRunning = null;
            setMockLanPort(null);
            mockBus.emit<GameExit>("game-exit", { instanceId, code, reason: failure, ...(mockRust.exitDetail(failure) ? { detail: mockRust.exitDetail(failure) } : {}) });
          });
          return;
        }
        const lines: Array<[string, GameLog["level"]]> = [
          ["wgpu: using adapter Vulkan (discrete GPU)", "info"],
          ["Assets: 3112 files checked, 0 to download", "info"],
          [`Connecting to ${server ?? "no server (main menu)"} as ${who}`, "info"],
          ["Authenticated with the Litoral account server", "info"],
          ["Joined the world", "info"],
        ];
        lines.forEach(([l, lv], idx) => at(idx * 450, () => pushLog(l, lv)));
        at(5 * 450 + 20_000, () => {
          pushLog("[launcher] Game exited with code 0");
          mockRunning = null;
          setMockLanPort(null);
          mockBus.emit<GameExit>("game-exit", { instanceId, code: 0 });
        });
      });
      return;
    }
    pushLog(`[launcher] Launching ${inst.name} (${inst.mcVersion}, ${inst.loader}) as ${username}`);
    prog("verifying", 0, "Verifying files");
    const installer = inst.loader === "forge" || inst.loader === "neoforge";
    if (installer) {
      const lines = [
        "Downloading installer",
        "Extracting profile",
        "Considering minecraft client jar",
        "Processing library net.neoforged:neoforge:21.1.172:universal",
        "Task: DOWNLOAD_MOJMAPS - the mappings file for the 1.21.1 client",
        "Task: MERGE_MAPPING - merging official mappings with SRG into a single TSRG2 file",
        "Task: PATCH - applying binary patches to the Minecraft client",
        "Done installing",
      ];
      lines.forEach((l, k) =>
        at(200 + k * 380, () =>
          mockBus.emit<LaunchProgress>("launch-progress", {
            instanceId, phase: "downloading", progress: 0.05 * (k / lines.length), message: l, stage: "loader",
          })));
    }
    const off = installer ? 3300 : 0;
    at(off + 500, () => prog("verifying", 0.55, "Verifying libraries"));
    at(off + 1000, () => prog("verifying", 1, "Verified"));
    for (let i = 1; i <= 10; i++) {
      at(off + 1100 + i * 260, () => prog("downloading", i / 10, `Downloading assets ${i * 10}%`));
    }
    at(off + 4000, () => {
      prog("launching", 1, "Starting Java");
      pushLog("[launcher] java -Xmx" + inst.ramMb + "M ... net.neoforged.fml.loading.targets.NeoForgeClientLaunchHandler");
    });
    at(off + 4600, () => {
      prog("running", 1, "Running");
      const lan = Number(window.sessionStorage.getItem("mockLan"));
      if (lan) at(1500, () => setMockLanPort(lan));
      MOCK_GAME_LINES.forEach(([l, lv], idx) => at(idx * 450, () => pushLog(l, lv)));
    });
    at(off + 4600 + MOCK_GAME_LINES.length * 450 + 20_000, () => {
      pushLog("[launcher] Game exited with code 0");
      mockRunning = null;
      setMockLanPort(null);
      const reason = inst.runtime === "rust" ? mockRust.exitReason() : undefined;
      mockBus.emit<GameExit>("game-exit", reason ? { instanceId, code: 1, reason, ...(mockRust.exitDetail(reason) ? { detail: mockRust.exitDetail(reason) } : {}) } : { instanceId, code: 0 });
    });
  },
  killGame: async (): Promise<void> => {
    if (!mockRunning) return;
    const instanceId = mockRunning;
    clearMockTimers();
    mockRunning = null;
    setMockLanPort(null);
    pushLog("[launcher] Game process killed", "warn");
    mockBus.emit<GameExit>("game-exit", { instanceId, code: null });
  },
  setLowPower: async (): Promise<void> => undefined,
  lanPort: async (): Promise<number | null> => mockLanPort,
  importScan: (folder?: string) => mockImport.scan(folder),
  importPreview: (origin: string, path: string) => mockImport.preview(origin, path),
  importRun: (origin: string, path: string, name?: string) => mockImport.run(origin, path, name),
  reportPreview: (args: ReportPreviewArgs) => mockReport.preview(args),
  reportText: (draftId: string, include: ReportSectionName[], comment?: string) => mockReport.text(draftId, include, comment),
  reportSaveFile: (draftId: string, include: ReportSectionName[], comment: string | undefined) => mockReport.saveFile(draftId, include, comment),
  reportSend: (args: ReportSendArgs) => mockReport.send(args),
  reportList: () => mockReport.list(),
  reportErase: (code: string) => mockReport.erase(code),
  rustCatalog: (refresh?: boolean) => mockRust.catalog(refresh),
  rustListVersions: (client: string) => mockRust.listVersions(client),
  rustStatus: (client: string) => mockRust.status(client),
  rustInstall: (client: string) => mockRust.install(client),
  rustReinstall: (client: string) => mockRust.reinstall(client, mockRunning !== null && mockInstances.find((i) => i.id === mockRunning)?.rustClient === client),
  screenshotsList: (instanceId: string) => mockScreenshots.list(instanceId),
  screenshotThumbnail: (instanceId: string, name: string) => mockScreenshots.thumbnail(instanceId, name),
  screenshotImage: (instanceId: string, name: string) => mockScreenshots.image(instanceId, name),
  screenshotDelete: (instanceId: string, name: string) => mockScreenshots.remove(instanceId, name),
  screenshotsOpen: (instanceId: string) => mockScreenshots.open(instanceId),
  listVersions: async (loader?: Loader): Promise<string[]> =>
    FALLBACK_VERSIONS.filter((v) => !loader || loader === "vanilla" || mockLoaderVersions(loader, v).length > 0),
  setGameSettings: async (): Promise<void> => undefined,
  openExternal: async (url: string): Promise<void> => {
    let u: URL;
    try { u = new URL(url); } catch { throw new Error("external_url_invalid: not a valid URL"); }
    if (u.protocol !== "https:") throw new Error("external_url_invalid: only https links can be opened");
    // Dev stand-ins for the native confirmation: *.blocked.test cannot show it, *.cancel.test is declined.
    if (/(^|\.)blocked\.test$/i.test(u.hostname)) throw new Error(`external_host_blocked: ${u.hostname}`);
    if (/(^|\.)cancel\.test$/i.test(u.hostname)) throw new Error("external_cancelled: cancelled");
    window.open(u.href, "_blank", "noopener,noreferrer");
  },
  validateJava: async (path: string): Promise<void> => {
    const p = path.trim();
    if (isNetworkPath(p)) throw new Error("java_invalid: not a working Java (network and device paths are not accepted)");
    if (/bad$/i.test(p)) throw new Error("java_invalid: not a working Java (mock)");
    if (p && !/[\\/]bin[\\/]javaw?(\.exe)?$/i.test(p)) throw new Error("java_not_found: Java executable not found");
  },
  probeJavaPath: async (path: string): Promise<number> => {
    if (isNetworkPath(path)) throw new Error("java_invalid: not a working Java (network and device paths are not accepted)");
    await new Promise((r) => window.setTimeout(r, 600));
    if (/bad$/i.test(path.trim())) throw new Error("java_invalid: not a working Java (mock)");
    return /8/.test(path) ? 8 : 21;
  },
  // A browser has no native dialogs (and `window.prompt` throws in embedded views): answer with a plausible path.
  pick: async (kind: "folder" | "file", current: string, extensions?: string[]): Promise<string | null> => {
    if (kind === "folder") return current.trim() || "C:\\Users\\Player\\Documents\\Minecraft";
    const ext = extensions?.[0];
    return ext ? `C:\\Users\\Player\\Downloads\\example.${ext}` : "C:\\Program Files\\Java\\jdk-21\\bin\\javaw.exe";
  },
  saveAs: async (defaultName: string): Promise<string | null> => `C:\\Users\\Player\\Downloads\\${defaultName}`,
  serverList: async (): Promise<ServerInfo[]> => {
    saveMockServers();
    return structuredClone(mockServers);
  },
  serverCreate: async (p: NewServerParams): Promise<ServerInfo> => {
    if (!p.acceptEula) throw new Error("eula_not_accepted: accept the Minecraft EULA to host a server");
    await mockServerInstall(p.instanceId ? MODDED_STEPS : VANILLA_STEPS, null);
    const software = p.software ?? "vanilla";
    const s: ServerInfo = { id: `srv-${Date.now().toString(36)}`, name: p.name, mcVersion: p.mcVersion, ramMb: p.ramMb, port: 25565 + mockServers.length, litoralOnly: p.litoralOnly, maxPlayers: 20, status: "stopped", address: null, backupHours: 3, loader: mockInstances.find((i) => i.id === p.instanceId)?.loader ?? "vanilla", software, softwareBuild: software === "vanilla" ? null : latestBuild(software, p.mcVersion).build, skippedMods: [], sourceInstanceId: p.instanceId, pendingMods: p.instanceId ? ["Corail Tombstone"] : [], autoRestart: true };
    mockServers.push(s);
    saveMockServers();
    return structuredClone(s);
  },
  setBackgroundPrefs: async (_closeToTray: boolean, _notify: boolean, language: string): Promise<void> => {
    mockSpanish = language === "es";
  },
  serversPrepareUpdate: async (): Promise<number> => {
    devFail("serversPrepareUpdate");
    return mockServers.filter((x) => x.status !== "stopped").length;
  },
  serverStats: async (id: string): Promise<ServerStats> => {
    devFail("server_stats");
    return mockPanel.stats(id);
  },
  serverPlayerAction: async (id: string, action: PlayerAction, name: string): Promise<void> => {
    await mockDelay(300);
    devFail("server_player_action");
    mockPanel.act(action, name);
    mockBus.emit<ServerLog>("server-log", { serverId: id, line: `> ${action} ${name}`, level: "info", ts: Date.now() });
  },
  serverBackupNow: async (_id: string): Promise<number> => {
    await mockDelay(1200);
    devFail("server_backup_now");
    return mockPanel.copy();
  },
  diagnose: async (kind: TargetKind, id: string, _lines: string[]): Promise<CrashReport> => {
    await mockDelay(600);
    devFail("diagnose");
    // A server that never started has no logs to read.
    if (kind === "server" && !mockServerRan.has(id)) return { findings: [], keyLines: [], sources: [] };
    const loader = kind === "server" ? mockServers.find((s) => s.id === id)?.loader : mockInstances.find((i) => i.id === id)?.loader;
    return mockDiagnosis(kind, loader === "vanilla");
  },
  diagExport: async (_kind: TargetKind, _id: string, _lines: string[], _names: string[], _dest: string): Promise<number> => {
    await mockDelay(900);
    devFail("diag_export");
    return 5;
  },
  saveZip: async (defaultName: string): Promise<string | null> => `C:\\Downloads\\${defaultName}`,
  ramAdvice: async (kind: TargetKind, id: string): Promise<RamAdvice> => {
    devFail("ram_advice");
    const total = await mockBackend.systemRamMb();
    if (kind === "server") {
      const s = mockServers.find((x) => x.id === id);
      if (!s) throw new Error(`Server ${id} not found`);
      const src = mockInstances.find((i) => i.id === s.sourceInstanceId);
      return mockRamAdvice(total, src?.modCount ?? 0, s.ramMb, src ? { id: src.id, name: src.name, ramMb: src.ramMb } : null);
    }
    const inst = mockInstances.find((i) => i.id === id);
    if (!inst) throw new Error(`Instance ${id} not found`);
    const srv = mockServers.find((x) => x.sourceInstanceId === id);
    return mockRamAdvice(total, inst.modCount, inst.ramMb, srv ? { id: srv.id, name: srv.name, ramMb: srv.ramMb } : null);
  },
  serverSetRam: async (id: string, ramMb: number): Promise<void> => {
    const s = mockServers.find((x) => x.id === id);
    if (s) s.ramMb = ramMb;
    saveMockServers();
  },
  serverSetBackupHours: async (id: string, hours: number): Promise<void> => {
    devFail("server_set_backup_hours");
    const s = mockServers.find((x) => x.id === id);
    if (s) s.backupHours = hours;
  },
  serverSetAutoRestart: async (id: string, enabled: boolean): Promise<void> => {
    const s = mockServers.find((x) => x.id === id);
    if (s) s.autoRestart = enabled;
  },
  serverDelete: async (id: string): Promise<void> => {
    mockServers = mockServers.filter((s) => s.id !== id);
    mockServerRan.delete(id);
    saveMockServers();
  },
  serverStart: async (id: string): Promise<void> => {
    mockShared.beforeStart(id);
    mockServerRan.add(id);
    saveMockServers();
    const set = (status: ServerInfo["status"]) => {
      const s = mockServers.find((x) => x.id === id);
      if (s) s.status = status;
      mockBus.emit<ServerStateEvent>("server-state", { serverId: id, status, exitCode: null });
    };
    const log = (line: string) => mockBus.emit<ServerLog>("server-log", { serverId: id, line, level: "info", ts: Date.now() });
    set("preparing");
    await mockServerInstall(START_STEPS, `server:${id}`);
    set("starting");
    log("[Server thread/INFO]: Starting minecraft server (browser preview)");
    setTimeout(() => { log("[Server thread/INFO]: Done (2.1s)! For help, type \"help\""); set("running"); }, 1200);
  },
  serverSyncMods: async (id: string, instanceId: string | null): Promise<SyncReport> => {
    await mockDelay(600);
    devFail("server_sync_mods");
    const s = mockServers.find((x) => x.id === id);
    if (s && instanceId) s.sourceInstanceId = instanceId;
    return { added: ["tombstone-neoforge-1.21.1.jar", "create-1.21.1.jar"], updated: [], removed: [], conflicts: [] };
  },
  serverStop: async (id: string): Promise<void> => {
    const s = mockServers.find((x) => x.id === id);
    if (s) { s.status = "stopped"; s.address = null; }
    mockBus.emit<ServerStateEvent>("server-state", { serverId: id, status: "stopped", exitCode: 0 });
  },
  serverKill: async (id: string): Promise<void> => mockBackendServerStop(id),
  serverAccessGet: async (_id: string): Promise<ServerAccess> => ({ whitelistEnabled: false, whitelist: [], ops: [] }),
  serverAccessSet: async (_id: string, whitelistEnabled: boolean, whitelist: string[], ops: string[]): Promise<AccessSaved> => {
    await mockDelay(400);
    devFail("server_access_set");
    // In the preview, names containing "fake" or "noexiste" have no account.
    const missing = (n: string) => /fake|noexiste/i.test(n);
    const unknown = [...new Set([...whitelist, ...ops].filter(missing))];
    return { access: { whitelistEnabled, whitelist: whitelist.filter((n) => !missing(n)), ops: ops.filter((n) => !missing(n)) }, unknown, check: "verified" };
  },
  serverCommand: async (id: string, line: string): Promise<void> => {
    mockBus.emit<ServerLog>("server-log", { serverId: id, line: `> ${line}`, level: "info", ts: Date.now() });
    const s = mockServers.find((x) => x.id === id);
    if (line === "crash" && s) {
      const set = (status: ServerInfo["status"]) => {
        s.status = status;
        mockBus.emit<ServerStateEvent>("server-state", { serverId: id, status, exitCode: 1 });
      };
      mockBus.emit<ServerLog>("server-log", { serverId: id, line: mockSpanish ? "[launcher] El servidor se cayó: código de salida 1" : "[launcher] The server crashed: exit code 1", level: "error", ts: Date.now() });
      set(s.autoRestart ? "restarting" : "stopped");
      if (s.autoRestart) mockBus.emit<ServerLog>("server-log", { serverId: id, line: mockSpanish ? "[launcher] Reiniciando en 5 segundos (intento 1 de 3)" : "[launcher] Restarting in 5 seconds (attempt 1 of 3)", level: "warn", ts: Date.now() });
      if (s.autoRestart) setTimeout(() => s.status === "restarting" && set("running"), 4000);
    }
  },
  serverLogs: async (id: string): Promise<ServerLog[]> =>
    mockServers.some((x) => x.id === id && x.resumed && !x.consoleLost && x.status === "running")
      ? [{ serverId: id, line: "[Server thread/INFO]: Done (8.2s)! For help, type \"help\"", level: "info", ts: Date.now() }]
      : [],
  serverShare: async (id: string): Promise<string> => {
    mockRejectedKey();
    const s = mockServers.find((x) => x.id === id);
    if (s) s.address = "preview.example.net:12345";
    return "preview.example.net:12345";
  },
  serverUnshare: async (): Promise<void> => undefined,
  exportInstance: async (_id: string, dest: string, _w: boolean, _p: boolean): Promise<ExportSummary> => ({ path: dest, files: 0, bytes: 0 }),
  perfRecommend: async (id: string): Promise<PerfRec[]> => {
    const mods = mockInstances.find((i) => i.id === id)?.modCount ?? 0;
    const base = mods === 0 ? 3072 : mods < 50 ? 4096 : mods < 150 ? 6144 : 8192;
    return [
      { profile: "light", ramMb: Math.floor((base * 3) / 4 / 256) * 256, preset: "aikar" },
      { profile: "balanced", ramMb: base, preset: "aikar" },
      { profile: "max", ramMb: base * 1.5, preset: "zgc" },
    ];
  },
  perfApply: async (id: string, profile: PerfProfile | null): Promise<Instance> => {
    const inst = mockInstances.find((i) => i.id === id);
    if (!inst) throw new Error("Instance not found");
    const rec = profile ? (await mockBackend.perfRecommend(id)).find((r) => r.profile === profile) : undefined;
    if (rec) inst.ramMb = rec.ramMb;
    inst.perfProfile = profile;
    return structuredClone(inst);
  },
  backupWorlds: async (_id: string): Promise<string[]> => ["Mi mundo", "Survival 2"],
  backupList: async (_id: string): Promise<WorldBackup[]> => structuredClone(mockBackups),
  backupCreate: async (_id: string, world: string): Promise<WorldBackup> => {
    const b: WorldBackup = { id: String(Date.now()), world, reason: "manual", created: Math.floor(Date.now() / 1000), size: 18_400_000 };
    mockBackups.unshift(b);
    return b;
  },
  backupRestore: async (_id: string, backup: string): Promise<WorldBackup> => {
    const b = mockBackups.find((x) => x.id === backup);
    if (!b) throw new Error("Backup not found");
    return b;
  },
  backupDelete: async (_id: string, backup: string): Promise<void> => {
    const i = mockBackups.findIndex((x) => x.id === backup);
    if (i >= 0) mockBackups.splice(i, 1);
  },
  friendsList: async (): Promise<FriendsState | null> => {
    if (!window.sessionStorage.getItem("mockLitoral")) return null;
    mockRefusal();
    await new Promise((r) => setTimeout(r, 250));
    return mockFriends;
  },
  friendsRequest: async (username: string): Promise<string> => {
    const name = username.trim();
    if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) throw new Error("bad_username: That is not a valid username.");
    if (name.toLowerCase() === "nobody") throw new Error("user_not_found: No user with that name.");
    if (mockFriends.friends.some((f) => f.username.toLowerCase() === name.toLowerCase())) throw new Error("already_friends: You are already friends.");
    mockFriends = { ...mockFriends, outgoing: [...mockFriends.outgoing, { id: Date.now(), username: name, createdAt: Date.now() / 1000 }] };
    return "pending";
  },
  friendsRespond: async (id: number, accept: boolean): Promise<void> => {
    const req = mockFriends.incoming.find((r) => r.id === id);
    mockFriends = {
      ...mockFriends,
      incoming: mockFriends.incoming.filter((r) => r.id !== id),
      friends: accept && req ? [...mockFriends.friends, { username: req.username, online: false, status: "offline", activity: null, lastSeen: null, skin: req.skin }] : mockFriends.friends,
    };
  },
  friendsRemove: async (username: string): Promise<void> => {
    mockFriends = {
      friends: mockFriends.friends.filter((f) => f.username !== username),
      incoming: mockFriends.incoming,
      outgoing: mockFriends.outgoing.filter((r) => r.username !== username),
    };
  },
  friendsPresence: async (): Promise<void> => undefined,
  // Set `sessionStorage.mockJoin` to gone, offline, incompatible, new or manual to preview each state.
  friendJoinCheck: async (username: string): Promise<JoinCheck> => {
    await mockDelay(600);
    const mode = window.sessionStorage.getItem("mockJoin");
    if (mode === "gone") throw new Error("not_hosting: That friend is not hosting anything right now.");
    if (mode === "offline") throw new Error("auth_server: could not reach the server");
    const inst = mockInstances.find((i) => i.loader !== "vanilla") ?? mockInstances[0];
    const names = ["Create", "Sophisticated Backpacks", "Waystones"];
    return {
      address: "edu-mold.tun.ply.gg",
      manifest: {
        name: `Mundo de ${username}`, mcVersion: inst?.mcVersion ?? "1.21.1", loader: inst?.loader ?? "fabric", loaderVersion: null, modpack: null,
        mods: names.map((name, i) => ({ source: "modrinth", kind: "mods", id: `m${i}`, file: `f${i}`, name, fileName: `${i}.jar`, sha1: null, modId: null })),
      },
      supported: mode !== "incompatible",
      candidate: mode === "new" || !inst ? null : { instanceId: inst.id, name: inst.name, add: names.slice(0, 2), different: ["Just Enough Items"], unavailable: [], extra: 2 },
    };
  },
  friendJoinAddress: async (): Promise<string> => {
    await mockDelay(200);
    return "edu-mold.tun.ply.gg";
  },
  friendJoinPrepare: async (_manifest: JoinManifest, instanceId: string | null): Promise<JoinPrepared> => {
    await mockDelay(900);
    const manual = window.sessionStorage.getItem("mockJoin") === "manual";
    return {
      instanceId: instanceId ?? mockInstances[0]?.id ?? "",
      installed: 2,
      blockedFiles: manual ? [{ projectId: 1, fileId: 2, name: "Waystones", fileName: "waystones.jar", websiteUrl: "https://www.curseforge.com/minecraft/mc-mods/waystones", folder: "mods" }] : [],
      failedFiles: [],
      unavailable: [],
    };
  },
  worldShare: async (port: number): Promise<string> => {
    await new Promise((r) => setTimeout(r, 600));
    mockRejectedKey();
    if (port < 1024 || port > 65535) throw new Error("bad_port: That is not a valid port.");
    return "edu-mold.tun.ply.gg";
  },
  worldUnshare: async (): Promise<void> => undefined,
  gameInvites: async (): Promise<GameInvite[]> =>
    window.sessionStorage.getItem("mockLitoral") ? [{ id: 1, from: "Alex_Lit", address: "edu-mold.tun.ply.gg", world: "Mundo survival", version: "1.21.1" }] : [],
  gameInviteSend: async (): Promise<void> => undefined,
  gameInviteDismiss: async (): Promise<void> => undefined,
  litoralSkin: async (): Promise<string | null> => {
    try {
      return window.sessionStorage.getItem("mockLitoralSkin");
    } catch {
      return null;
    }
  },
  litoralStatus: async (): Promise<LitoralAccount | null> => {
    try {
      const raw = window.sessionStorage.getItem("mockLitoral");
      return raw ? (JSON.parse(raw) as LitoralAccount) : null;
    } catch {
      return null;
    }
  },
  litoralLogin: async (server: string, username: string, password: string): Promise<LitoralAccount> => {
    await new Promise((r) => window.setTimeout(r, 700));
    devFail("litoral_login");
    if (username.trim().toLowerCase() === "banned") throw new Error("account_banned: This account is banned. Reason: Repeated insults");
    if (!server.trim()) throw new Error("invalid: enter the account server address");
    if (/^http:\/\/(?!localhost|127\.)/i.test(server.trim())) throw new Error("invalid: the account server must use https");
    if (password.length < 8 || username.trim().toLowerCase() === "wrong") throw new Error("auth_bad_credentials: wrong username or password");
    const account = { name: username.trim(), uuid: "710d7094d857474cb966a12fd9f760e0", server: server.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "") };
    try {
      window.sessionStorage.setItem("mockLitoral", JSON.stringify(account));
    } catch {
      /* ignore */
    }
    return account;
  },
  litoralLogout: async (): Promise<void> => {
    try {
      window.sessionStorage.removeItem("mockLitoral");
    } catch {
      /* ignore */
    }
  },
  mrSearch: async (p: CfSearchParams): Promise<MrSearchResult> => {
    await sleep(250);
    const all: MrProject[] = [
      ["AANobbMI", "sodium", "Sodium", "The fastest rendering optimization mod for Minecraft.", "jellysquid3", 98_000_000],
      ["P7dR8mSH", "fabric-api", "Fabric API", "Lightweight and modular API for Fabric mods.", "modmuss50", 120_000_000],
      ["YL57xq9U", "iris", "Iris Shaders", "A modern shaders mod compatible with existing shader packs.", "coderbot", 52_000_000],
      ["gvQqBUqZ", "lithium", "Lithium", "A Fabric mod which optimizes many areas of the game.", "jellysquid3", 60_000_000],
    ].map(([id, slug, name, summary, author, downloads]) => ({
      id: id as string, slug: slug as string, name: name as string, summary: summary as string, author: author as string,
      downloads: downloads as number, logoUrl: null, categories: ["optimization"], url: `https://modrinth.com/mod/${slug as string}`,
    }));
    const q = p.query.trim().toLowerCase();
    const projects = all.filter((m) => !q || m.name.toLowerCase().includes(q));
    return { projects: p.page ? [] : projects, total: projects.length };
  },
  mrListVersions: async (_project: string, mcVersion?: string, loader?: Loader): Promise<MrVersion[]> => {
    await sleep(150);
    const v = mcVersion ?? "1.21.1";
    return [{ id: "v1", name: "1.0.0", versionNumber: "1.0.0", releaseType: "release", date: "2025-01-01T00:00:00Z", gameVersions: [v], loaders: [loader ?? "fabric"], fileName: "mod-1.0.0.jar", size: 1_200_000 }];
  },
  mrInstall: async (_instanceId: string, project: string, _version: string | undefined, _kind: CfKind): Promise<MrInstallOut> => {
    await sleep(600);
    return { installed: [project], failed: [] };
  },
  mrInstallModpack: async (_project: string, _version?: string, name?: string): Promise<ModpackInstallResult> => {
    await sleep(600);
    const inst = { ...mockInstances[0]!, id: `mr-${Date.now()}`, name: name || "Modrinth pack" };
    mockInstances = [...mockInstances, inst];
    return { instance: inst, packName: name || "Modrinth pack", packVersion: "1.0.0", installed: 3, total: 3, blockedFiles: [], failedFiles: [] };
  },
  mrListInstalled: async (_instanceId: string, _check: boolean): Promise<MrInstalledMod[]> => mockUpdates.mrList(),
  mrRemove: mockUpdates.mrRemove,
  mrUpdateAll: mockUpdates.mrUpdateAll,
  modOrphans: mockUpdates.orphans,
  packStatus: mockUpdates.packStatus,
  packUpdate: mockUpdates.packUpdate,
  installPause: async (paused: boolean): Promise<void> => mockControl.pause(paused),
  installCancel: async (): Promise<void> => mockControl.cancel(),
  serverBackupWorlds: mockUpdates.serverBackupWorlds,
  serverBackupList: mockUpdates.serverBackupList,
  serverBackupCreate: mockUpdates.serverBackupCreate,
  serverBackupRestore: mockUpdates.serverBackupRestore,
  serverBackupDelete: mockUpdates.serverBackupDelete,
  ...createMockServerExtras(() => mockServers, (command) => devFail(command), {
    instances: () => mockInstances,
    setInstanceRam: (id, ramMb) => {
      mockInstances = mockInstances.map((i) => (i.id === id ? { ...i, ramMb } : i));
    },
    setServerRam: (id, ramMb) => {
      const s = mockServers.find((x) => x.id === id);
      if (s) s.ramMb = ramMb;
      saveMockServers();
    },
    hasRun: (id) => mockServerRan.has(id),
    totalRamMb: 16 * 1024,
  }),
  ...createMockInvites({
    delay: mockDelay,
    befriend: (username) => {
      if (mockFriends.friends.some((f) => f.username === username)) return;
      mockFriends = { ...mockFriends, friends: [...mockFriends.friends, { username, online: true, status: "online", activity: null, lastSeen: null, joinable: window.sessionStorage.getItem("mockInviteState") === "hosting", skin: null }] };
    },
  }),
  ...mockChat,
  ...mockCommunities,
  chatInbox: async () => {
    if (window.sessionStorage.getItem("mockLitoral")) mockRefusal();
    return { ...(await mockCommunities.chatInbox()), server: mockStatus(), passwordResetAt: mockFlags().includes("reset") ? Math.floor(Date.now() / 1000) - 3600 : null };
  },
  litoralPublic: async (_server: string, what: "status" | "news"): Promise<unknown> => {
    await mockDelay(what === "news" ? 500 : 150);
    if (mockFlags().includes("offline")) throw new Error("auth_server: could not reach the server");
    return what === "news" ? mockNews() : mockStatus();
  },
  sharePreview: async (_instanceId: string): Promise<RecipeBuild> => ({
    recipe: { name: "Mi pack", mcVersion: "1.21.1", loader: "fabric", loaderVersion: null, mods: [{ source: "modrinth", kind: "mods", id: "AANobbMI", file: "v1", name: "Sodium" }] },
    untracked: 1,
  }),
  shareSend: async (instanceId: string, username: string): Promise<RecipeBuild> => {
    const b = await (async () => ({
      recipe: { name: "Mi pack", mcVersion: "1.21.1", loader: "fabric", loaderVersion: null, mods: [{ source: "modrinth" as const, kind: "mods" as const, id: "AANobbMI", file: "v1", name: "Sodium" }] },
      untracked: 1,
    }))();
    void instanceId;
    mockChat.pushInstance(username, b.recipe);
    return b;
  },
  shareInstall: async (recipe: SharedInstance): Promise<RecipeInstall> => {
    await sleep(700);
    const inst = { ...mockInstances[0]!, id: `share-${Date.now()}`, name: recipe.name };
    mockInstances = [...mockInstances, inst];
    return { instanceId: inst.id, installed: recipe.mods.length, failed: [] };
  },
  skinGet: async (): Promise<SkinInfo | null> => {
    try {
      const d = window.sessionStorage.getItem("mockLitoralSkin");
      return d ? { model: "classic", dataUrl: d } : null;
    } catch {
      return null;
    }
  },
  skinSet: async (_path: string, _model: "classic" | "slim"): Promise<void> => {
    await sleep(300);
  },
  skinRemove: async (): Promise<void> => {
    try {
      window.sessionStorage.removeItem("mockLitoralSkin");
    } catch {
      /* ignore */
    }
  },
  cfKeyStatus: mockCf.keyStatus,
  cfSetKey: mockCf.setKey,
  cfSearch: mockCf.search,
  cfListFiles: mockCf.listFiles,
  cfInstallMod: mockCf.installMod,
  cfRemoveMod: async (instanceId: string, projectId: number): Promise<void> => {
    const gone = (await mockCf.listInstalled(instanceId)).find((m) => m.projectId === projectId);
    await mockCf.removeMod(instanceId, projectId);
    if (gone) mockUpdates.saveModBackup("remove", [gone.projectName]);
  },
  cfListInstalledMods: mockCf.listInstalled,
  cfCheckModUpdates: async (_instanceId: string): Promise<ModUpdate[]> => [],
  cfUpdateMods: async (_instanceId: string, _projectIds?: number[]): Promise<ModUpdateResult> => ({ outcomes: [], backupId: null, blockedFiles: [] }),
  cfListModBackups: mockUpdates.listModBackups,
  cfRestoreModBackup: mockUpdates.restoreModBackup,
  cfInstallModpack: mockCf.installModpack,
  cfImportManualFiles: mockCf.importManual,
  importMrpack: mockCf.importMrpack,
  runningInstance: async (): Promise<string | null> => mockRunning,
  getLogs: async (): Promise<GameLog[]> => [...mockLogs],
};

/* ------------------------------------------------------------------ */
/* Tauri backend                                                       */
/* ------------------------------------------------------------------ */

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

async function tauriListen<T>(event: string, cb: (p: T) => void): Promise<Unlisten> {
  const { listen } = await import("@tauri-apps/api/event");
  return listen<T>(event, (e) => cb(e.payload));
}

const real = {
  callPoll: (after: number) => tauriInvoke<CallPoll>("call_poll", { after }),
  callStart: (username: string) => tauriInvoke<number>("call_start", { username }),
  callAccept: (id: number) => tauriInvoke<void>("call_accept", { id }),
  callLeave: (id: number) => tauriInvoke<void>("call_leave", { id }),
  callSignal: (id: number, to: string, kind: CallSignalKind, sdp: string) => tauriInvoke<void>("call_signal", { id, to, kind, sdp }),
  callSetActive: (active: boolean) => tauriInvoke<void>("call_set_active", { active }),
  callAnnounce: (from: string) => tauriInvoke<void>("call_announce", { from }),
  callPttKey: (key: string | null) => tauriInvoke<void>("call_ptt_key", { key }),
  callEscalate: (id: number) => tauriInvoke<Escalation>("call_escalate", { id }),
  callToken: (id: number) => tauriInvoke<RelayPass>("call_token", { id }),
  voiceJoin: (channel: number) => tauriInvoke<void>("voice_join", { channel }),
  voiceLeave: (channel: number) => tauriInvoke<void>("voice_leave", { channel }),
  voicePoll: (channel: number, after: number) => tauriInvoke<CallPoll>("voice_poll", { channel, after }),
  voiceSignal: (channel: number, to: string, kind: CallSignalKind, sdp: string) => tauriInvoke<void>("voice_signal", { channel, to, kind, sdp }),
  voiceEscalate: (channel: number) => tauriInvoke<Escalation>("voice_escalate", { channel }),
  voiceToken: (channel: number) => tauriInvoke<RelayPass>("voice_token", { channel }),
  listInstances: () => tauriInvoke<Instance[]>("list_instances"),
  createInstance: (n: NewInstance) => tauriInvoke<Instance>("create_instance", { data: n }),
  deleteInstance: (id: string) => tauriInvoke<void>("delete_instance", { id }),
  updateInstance: (id: string, patch: InstancePatch) =>
    tauriInvoke<Instance>("update_instance", { id, patch }),
  systemRamMb: () => tauriInvoke<number>("system_ram_mb"),
  play: (instanceId: string, username: string, online?: boolean, server?: string) =>
    tauriInvoke<void>("play", { instanceId, username, online: online ?? false, server: server ?? null }),
  killGame: () => tauriInvoke<void>("kill_game"),
  lanPort: () => tauriInvoke<number | null>("lan_port"),
  friendInviteTake: () => tauriInvoke<string | null>("friend_invite_take"),
  friendInviteCreate: (days?: number) => tauriInvoke<NewFriendInvite>("friend_invite_create", { days }),
  friendInvitesList: () => tauriInvoke<SentFriendInvite[]>("friend_invites_list"),
  friendInviteRevoke: (id: number) => tauriInvoke<void>("friend_invite_revoke", { id }),
  friendInviteLookup: (code: string) => tauriInvoke<FriendInviteInfo>("friend_invite_lookup", { code }),
  friendInviteRedeem: (code: string) => tauriInvoke<FriendInviteRedeemed>("friend_invite_redeem", { code }),
  importScan: (folder?: string) => tauriInvoke<ImportScan>("import_scan", { folder }),
  importPreview: (origin: string, path: string) => tauriInvoke<ImportPreview>("import_preview", { origin, path }),
  importRun: (origin: string, path: string, name?: string) => tauriInvoke<ImportResult>("import_run", { origin, path, name }),
  reportPreview: (args: ReportPreviewArgs) => tauriInvoke<ReportPreview>("report_preview", { args }),
  reportText: (draftId: string, include: ReportSectionName[], comment?: string) => tauriInvoke<string>("report_text", { args: { draftId, include, comment } }),
  reportSaveFile: (draftId: string, include: ReportSectionName[], comment: string | undefined) =>
    tauriInvoke<boolean>("report_save_file", { args: { draftId, include, comment } }),
  reportSend: (args: ReportSendArgs) => tauriInvoke<ReportReceipt>("report_send", { args }),
  reportList: () => tauriInvoke<ReportReceipt[]>("report_list"),
  reportErase: (code: string) => tauriInvoke<void>("report_erase", { code }),
  rustCatalog: (refresh?: boolean) => tauriInvoke<RustCatalog>("rust_catalog", { refresh }),
  rustListVersions: (client: string) => tauriInvoke<RustVersion[]>("rust_list_versions", { client }),
  rustStatus: (client: string) => tauriInvoke<RustInstallStatus>("rust_status", { client }),
  rustInstall: (client: string) => tauriInvoke<RustInstallStatus>("rust_install", { client }),
  rustReinstall: (client: string) => tauriInvoke<RustInstallStatus>("rust_reinstall", { client }),
  screenshotsList: (instanceId: string) => tauriInvoke<Screenshot[]>("screenshots_list", { instanceId }),
  screenshotThumbnail: (instanceId: string, name: string) => tauriInvoke<string>("screenshot_thumbnail", { instanceId, name }),
  screenshotImage: (instanceId: string, name: string) => tauriInvoke<string>("screenshot_image", { instanceId, name }),
  screenshotDelete: (instanceId: string, name: string) => tauriInvoke<void>("screenshot_delete", { instanceId, name }),
  screenshotsOpen: (instanceId: string) => tauriInvoke<void>("screenshots_open", { instanceId }),
  setLowPower: (enabled: boolean) => tauriInvoke<void>("set_low_power", { enabled }),
  setBackgroundPrefs: (closeToTray: boolean, notify: boolean, language: string) =>
    tauriInvoke<void>("set_background_prefs", { closeToTray, notify, language }),
  listVersions: (loader?: Loader) => tauriInvoke<string[]>("list_versions", { loader }),
  listLoaderVersions: (loader: Loader, mcVersion: string) =>
    tauriInvoke<LoaderVersion[]>("list_loader_versions", { loader, mcVersion }),
  setGameSettings: (s: GameSettingsPayload) => tauriInvoke<void>("set_game_settings", { settings: s }),
  openExternal: (url: string) => tauriInvoke<void>("open_external", { url }),
  probeJavaPath: (path: string) => tauriInvoke<number>("probe_java_path", { path }),
  validateJava: (path: string) => tauriInvoke<void>("validate_java", { path }),
  pick: async (kind: "folder" | "file", current: string, extensions?: string[]): Promise<string | null> => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const r = await open({
      directory: kind === "folder",
      multiple: false,
      defaultPath: current || undefined,
      filters: extensions ? [{ name: extensions.join(", "), extensions }] : undefined,
    });
    return typeof r === "string" ? r : null;
  },
  saveAs: async (defaultName: string): Promise<string | null> => {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const r = await save({ defaultPath: defaultName, filters: [{ name: "Litoral instance", extensions: ["litoralpack"] }] });
    return typeof r === "string" ? r : null;
  },
  diagnose: (kind: TargetKind, id: string, lines: string[]) => tauriInvoke<CrashReport>("diagnose", { kind, id, lines }),
  diagExport: (kind: TargetKind, id: string, lines: string[], names: string[], dest: string) =>
    tauriInvoke<number>("diag_export", { kind, id, lines, names, dest }),
  saveZip: async (defaultName: string): Promise<string | null> => {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const r = await save({ defaultPath: defaultName, filters: [{ name: "Zip", extensions: ["zip"] }] });
    return typeof r === "string" ? r : null;
  },
  ramAdvice: (kind: TargetKind, id: string) => tauriInvoke<RamAdvice>("ram_advice", { kind, id }),
  serverSetRam: (id: string, ramMb: number) => tauriInvoke<void>("server_set_ram", { id, ramMb }),
  exportInstance: (instanceId: string, dest: string, includeWorlds: boolean, includePersonal: boolean) =>
    tauriInvoke<ExportSummary>("export_instance", { instanceId, dest, includeWorlds, includePersonal }),
  perfRecommend: (id: string) => tauriInvoke<PerfRec[]>("perf_recommend", { id }),
  perfApply: (id: string, profile: PerfProfile | null) => tauriInvoke<Instance>("perf_apply", { id, profile }),
  backupWorlds: (id: string) => tauriInvoke<string[]>("backup_worlds", { id }),
  backupList: (id: string) => tauriInvoke<WorldBackup[]>("backup_list", { id }),
  backupCreate: (id: string, world: string) => tauriInvoke<WorldBackup>("backup_create", { id, world }),
  backupRestore: (id: string, backup: string) => tauriInvoke<WorldBackup>("backup_restore", { id, backup }),
  backupDelete: (id: string, backup: string) => tauriInvoke<void>("backup_delete", { id, backup }),
  serverList: () => tauriInvoke<ServerInfo[]>("server_list"),
  serverCreate: (p: NewServerParams) => tauriInvoke<ServerInfo>("server_create", { ...p }),
  serverDelete: (id: string) => tauriInvoke<void>("server_delete", { id }),
  serversPrepareUpdate: () => tauriInvoke<number>("servers_prepare_update"),
  serverSetAutoRestart: (id: string, enabled: boolean) => tauriInvoke<void>("server_set_auto_restart", { id, enabled }),
  serverStats: (id: string) => tauriInvoke<ServerStats>("server_stats", { id }),
  serverPlayerAction: (id: string, action: PlayerAction, name: string) => tauriInvoke<void>("server_player_action", { id, action, name }),
  serverBackupNow: (id: string) => tauriInvoke<number>("server_backup_now", { id }),
  serverSetBackupHours: (id: string, hours: number) => tauriInvoke<void>("server_set_backup_hours", { id, hours }),
  serverStart: (id: string) => tauriInvoke<void>("server_start", { id }),
  serverSyncMods: (id: string, instanceId: string | null) => tauriInvoke<SyncReport>("server_sync_mods", { id, instanceId }),
  serverStop: (id: string) => tauriInvoke<void>("server_stop", { id }),
  serverKill: (id: string) => tauriInvoke<void>("server_kill", { id }),
  serverAccessGet: (id: string) => tauriInvoke<ServerAccess>("server_access_get", { id }),
  serverAccessSet: (id: string, whitelistEnabled: boolean, whitelist: string[], ops: string[]) =>
    tauriInvoke<AccessSaved>("server_access_set", { id, whitelistEnabled, whitelist, ops }),
  serverCommand: (id: string, line: string) => tauriInvoke<void>("server_command", { id, line }),
  serverLogs: (id: string) => tauriInvoke<ServerLog[]>("server_logs", { id }),
  serverShare: (id: string) => tauriInvoke<string>("server_share", { id }),
  sharedList: () => tauriInvoke<SharedList>("shared_list"),
  sharedPreview: (id: string) => tauriInvoke<SharedPreview>("shared_preview", { id }),
  sharedShare: (id: string, username: string) => tauriInvoke<SharedTransfer>("shared_share", { id, username }),
  sharedSync: (id: string) => tauriInvoke<SharedTransfer>("shared_sync", { id }),
  sharedResolve: (id: string, choice: SharedChoice) => tauriInvoke<void>("shared_resolve", { id, choice }),
  sharedJoin: (sharedId: string, acceptEula: boolean) => tauriInvoke<SharedJoined>("shared_join", { sharedId, acceptEula }),
  sharedRemoveMember: (sharedId: string, username: string) => tauriInvoke<void>("shared_remove_member", { sharedId, username }),
  sharedStop: (id: string) => tauriInvoke<void>("shared_stop", { id }),
  serverUnshare: () => tauriInvoke<void>("server_unshare"),
  cfKeyStatus: () => tauriInvoke<boolean>("cf_key_status"),
  litoralSkin: () => tauriInvoke<string | null>("litoral_skin"),
  friendsList: () => tauriInvoke<FriendsState | null>("friends_list"),
  friendsRequest: (username: string) => tauriInvoke<string>("friends_request", { username }),
  friendsRespond: (id: number, accept: boolean) => tauriInvoke<void>("friends_respond", { id, accept }),
  friendsRemove: (username: string) => tauriInvoke<void>("friends_remove", { username }),
  friendsPresence: (status: string, activity: string | null) => tauriInvoke<void>("friends_presence", { status, activity }),
  friendJoinCheck: (username: string) => tauriInvoke<JoinCheck>("friend_join_check", { username }),
  friendJoinAddress: (username: string) => tauriInvoke<string>("friend_join_address", { username }),
  friendJoinPrepare: (manifest: JoinManifest, instanceId: string | null) => tauriInvoke<JoinPrepared>("friend_join_prepare", { manifest, instanceId }),
  worldShare: (port: number) => tauriInvoke<string>("world_share", { port }),
  worldUnshare: () => tauriInvoke<void>("world_unshare"),
  gameInvites: () => tauriInvoke<GameInvite[]>("game_invites"),
  gameInviteSend: (username: string, address: string, world: string | null) => tauriInvoke<void>("game_invite_send", { username, address, world }),
  gameInviteDismiss: (id: number) => tauriInvoke<void>("game_invite_dismiss", { id }),
  litoralStatus: () => tauriInvoke<LitoralAccount | null>("litoral_status"),
  litoralLogin: (server: string, username: string, password: string) =>
    tauriInvoke<LitoralAccount>("litoral_login", { server, username, password }),
  litoralLogout: () => tauriInvoke<void>("litoral_logout"),
  mrSearch: (p: CfSearchParams) => tauriInvoke<MrSearchResult>("mr_search", { ...p }),
  mrListVersions: (project: string, mcVersion?: string, loader?: Loader) =>
    tauriInvoke<MrVersion[]>("mr_list_versions", { project, mcVersion, loader }),
  mrInstall: (instanceId: string, project: string, version: string | undefined, kind: CfKind) =>
    tauriInvoke<MrInstallOut>("mr_install", { instanceId, project, version, kind }),
  mrInstallModpack: (project: string, version?: string, name?: string) =>
    tauriInvoke<ModpackInstallResult>("mr_install_modpack", { project, version, name }),
  mrListInstalled: (instanceId: string, checkUpdates: boolean) => tauriInvoke<MrInstalledMod[]>("mr_list_installed", { instanceId, checkUpdates }),
  mrRemove: (instanceId: string, project: string) => tauriInvoke<void>("mr_remove", { instanceId, project }),
  chatSend: (username: string, text: string, replyTo: number | null, clientId: string, retry: boolean) =>
    tauriInvoke<number>("chat_send", { username, text, replyTo, clientId, retry }),
  chatConversation: (username: string, after: number) => tauriInvoke<ChatPage>("chat_conversation", { with: username, after }),
  chatReact: (username: string, id: number, emoji: string, on: boolean) => tauriInvoke<void>("chat_react", { with: username, id, emoji, on }),
  chatTyping: (username: string) => tauriInvoke<void>("chat_typing", { with: username }),
  /** The bytes go as the raw IPC body; the description travels in a header. */
  chatUpload: async (file: ChatUpload, bytes: Uint8Array, onProgress: (sent: number, total: number) => void): Promise<number> => {
    const { invoke } = await import("@tauri-apps/api/core");
    const uploadId = crypto.randomUUID();
    const stop = await tauriListen<{ id: string; sent: number; total: number }>("chat-upload", (p) => p.id === uploadId && onProgress(p.sent, p.total));
    try {
      return await invoke<number>("chat_upload", bytes, { headers: { "x-meta": encodeURIComponent(JSON.stringify({ ...file, uploadId })) } });
    } finally {
      stop();
    }
  },
  chatFile: (id: number) => tauriInvoke<ArrayBuffer>("chat_file", { id }),
  chatFileSave: (id: number, name: string) => tauriInvoke<boolean>("chat_file_save", { id, name }),
  chatInbox: () => tauriInvoke<Inbox>("chat_inbox"),
  litoralPublic: (server: string, what: "status" | "news") => tauriInvoke<unknown>("litoral_public", { server, what }),
  communityDetail: (id: number) => tauriInvoke<CommunityDetail>("community_detail", { id }),
  communityMessages: (channelId: number, after: number) => tauriInvoke<ChannelPage>("community_messages", { channelId, after }),
  communityAction: (action: CommunityAction) => tauriInvoke<CommunityResult>("community_action", { action }),
  sharePreview: (instanceId: string) => tauriInvoke<RecipeBuild>("share_preview", { instanceId }),
  shareSend: (instanceId: string, username: string) => tauriInvoke<RecipeBuild>("share_send", { instanceId, username }),
  shareInstall: (recipe: SharedInstance) => tauriInvoke<RecipeInstall>("share_install", { recipe }),
  skinGet: () => tauriInvoke<SkinInfo | null>("skin_get"),
  skinSet: (path: string, model: "classic" | "slim") => tauriInvoke<void>("skin_set", { path, model }),
  skinRemove: () => tauriInvoke<void>("skin_remove"),
  cfSetKey: (key: string) => tauriInvoke<void>("cf_set_key", { key }),
  cfSearch: (p: CfSearchParams) => tauriInvoke<CfSearchResult>("cf_search", { ...p }),
  cfListFiles: (projectId: number, mcVersion?: string, loader?: Loader) =>
    tauriInvoke<CfFile[]>("cf_list_files", { projectId, mcVersion, loader }),
  cfInstallMod: (instanceId: string, projectId: number, fileId?: number) =>
    tauriInvoke<ModInstallResult>("cf_install_mod", { instanceId, projectId, fileId }),
  cfRemoveMod: (instanceId: string, projectId: number) => tauriInvoke<void>("cf_remove_mod", { instanceId, projectId }),
  cfListInstalledMods: (instanceId: string) => tauriInvoke<InstalledMod[]>("cf_list_installed_mods", { instanceId }),
  cfCheckModUpdates: (instanceId: string) => tauriInvoke<ModUpdate[]>("cf_check_mod_updates", { instanceId }),
  cfUpdateMods: (instanceId: string, projectIds?: number[]) =>
    tauriInvoke<ModUpdateResult>("cf_update_mods", { instanceId, projectIds: projectIds ?? null }),
  cfListModBackups: (instanceId: string) => tauriInvoke<ModBackup[]>("cf_list_mod_backups", { instanceId }),
  cfRestoreModBackup: (instanceId: string, backupId: string) =>
    tauriInvoke<number>("cf_restore_mod_backup", { instanceId, backupId }),
  mrUpdateAll: (instanceId: string) => tauriInvoke<MrUpdateResult>("mr_update_all", { instanceId }),
  modOrphans: (instanceId: string) => tauriInvoke<Orphan[]>("mod_orphans", { instanceId }),
  packStatus: (instanceId: string) => tauriInvoke<PackStatus | null>("pack_status", { instanceId }),
  packUpdate: (instanceId: string, versionId: string) => tauriInvoke<PackUpdateResult>("pack_update", { instanceId, versionId }),
  installPause: (paused: boolean) => tauriInvoke<void>("install_pause", { paused }),
  installCancel: () => tauriInvoke<void>("install_cancel"),
  serverBackupWorlds: (id: string) => tauriInvoke<string[]>("server_backup_worlds", { id }),
  serverBackupList: (id: string) => tauriInvoke<WorldBackup[]>("server_backup_list", { id }),
  serverBackupCreate: (id: string, world: string) => tauriInvoke<WorldBackup>("server_backup_create", { id, world }),
  serverBackupRestore: (id: string, backup: string) => tauriInvoke<WorldBackup>("server_backup_restore", { id, backup }),
  serverBackupDelete: (id: string, backup: string) => tauriInvoke<void>("server_backup_delete", { id, backup }),
  serverSoftwareVersions: (software: ServerSoftware) => tauriInvoke<string[]>("server_software_versions", { software }),
  serverSoftwareBuild: (software: ServerSoftware, mcVersion: string) => tauriInvoke<SoftwareBuild>("server_software_build", { software, mcVersion }),
  serverSoftwareUpdate: (id: string, mcVersion: string | null, allowExperimental: boolean) =>
    tauriInvoke<SoftwareUpdate>("server_software_update", { id, mcVersion, allowExperimental }),
  serverPluginsList: (id: string) => tauriInvoke<ServerPlugin[]>("server_plugins_list", { id }),
  serverPluginAdd: (id: string) => tauriInvoke<ServerPlugin | null>("server_plugin_add", { id }),
  serverPluginSetEnabled: (id: string, file: string, enabled: boolean) => tauriInvoke<ServerPlugin>("server_plugin_set_enabled", { id, file, enabled }),
  serverPluginRemove: (id: string, file: string) => tauriInvoke<void>("server_plugin_remove", { id, file }),
  serverPluginsOpen: (id: string) => tauriInvoke<void>("server_plugins_open", { id }),
  serverScheduleGet: (id: string) => tauriInvoke<ServerScheduleView>("server_schedule_get", { id }),
  serverScheduleSet: (id: string, schedule: ServerSchedule) => tauriInvoke<ServerScheduleView>("server_schedule_set", { id, schedule }),
  diagnoseFixes: (kind: TargetKind, id: string, lines: string[]) => tauriInvoke<CrashFix[]>("diagnose_fixes", { kind, id, lines }),
  applyFix: (kind: TargetKind, id: string, fixId: string, lines: string[]) => tauriInvoke<FixResult>("apply_fix", { kind, id, fixId, lines }),
  cfInstallModpack: (projectId: number, fileId?: number, name?: string) =>
    tauriInvoke<ModpackInstallResult>("cf_install_modpack", { projectId, fileId, name }),
  cfImportManualFiles: (instanceId: string, dir: string) =>
    tauriInvoke<ManualImportResult>("cf_import_manual_files", { instanceId, dir }),
  importMrpack: (path: string, name?: string) => tauriInvoke<ModpackInstallResult>("import_mrpack", { path, name }),
  runningInstance: () => tauriInvoke<string | null>("running_instance"),
  getLogs: () => tauriInvoke<GameLog[]>("get_logs"),
};

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

const backend = () => (isTauri() ? real : mockBackend);

function listen<T>(event: string, cb: (p: T) => void): () => void {
  // Returns a sync disposer even though Tauri's listen is async.
  if (!isTauri()) return mockBus.on<T>(event, cb);
  let off: Unlisten | null = null;
  let disposed = false;
  void tauriListen<T>(event, cb).then((u) => {
    if (disposed) u();
    else off = u;
  });
  return () => {
    disposed = true;
    off?.();
  };
}

let inFlight = 0;
/** Commands still waiting for an answer: freeing the window now would lose it. */
export const ipcPending = (): number => inFlight;

const signingIn = (server: string, username: string, password: string) => backend().litoralLogin(server, username, password);
const wrap = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
  async (...a: A): Promise<R> => {
    inFlight += 1;
    try {
      return await fn(...a);
    } catch (e) {
      const coded = /^([a-z][a-z0-9_]*): ([\s\S]*)$/.exec(e instanceof Error ? e.message : String(e));
      // Signing in may be about another account, so it only shows its own error.
      if (coded && (fn as unknown) !== signingIn) serverStore.failed(coded[1]!, coded[2]!);
      throw toAppError(e);
    } finally {
      inFlight -= 1;
    }
  };

export const ipc = {
  serverSoftwareVersions: wrap((software: ServerSoftware) => backend().serverSoftwareVersions(software)),
  serverSoftwareBuild: wrap((software: ServerSoftware, mcVersion: string) => backend().serverSoftwareBuild(software, mcVersion)),
  serverSoftwareUpdate: wrap((id: string, mcVersion: string | null, allowExperimental: boolean) => backend().serverSoftwareUpdate(id, mcVersion, allowExperimental)),
  serverPluginsList: wrap((id: string) => backend().serverPluginsList(id)),
  serverPluginAdd: wrap((id: string) => backend().serverPluginAdd(id)),
  serverPluginSetEnabled: wrap((id: string, file: string, enabled: boolean) => backend().serverPluginSetEnabled(id, file, enabled)),
  serverPluginRemove: wrap((id: string, file: string) => backend().serverPluginRemove(id, file)),
  serverPluginsOpen: wrap((id: string) => backend().serverPluginsOpen(id)),
  serverScheduleGet: wrap((id: string) => backend().serverScheduleGet(id)),
  serverScheduleSet: wrap((id: string, schedule: ServerSchedule) => backend().serverScheduleSet(id, schedule)),
  diagnoseFixes: wrap((kind: TargetKind, id: string, lines: string[]) => backend().diagnoseFixes(kind, id, lines)),
  applyFix: wrap((kind: TargetKind, id: string, fixId: string, lines: string[]) => backend().applyFix(kind, id, fixId, lines)),
  /** Frees the window; the browser preview has none to free. */
  uiSleep: (snapshot: UiSnapshot): Promise<boolean> => (isTauri() ? tauriInvoke<boolean>("ui_sleep", { snapshot }) : Promise.resolve(false)),
  uiRestore: (): Promise<UiSnapshot | null> => (isTauri() ? tauriInvoke<UiSnapshot | null>("ui_restore") : Promise.resolve(null)),
  onSleepRequest: (cb: () => void) => listen<null>("sleep-request", cb),
  onWindowAway: (cb: (away: boolean) => void) => listen<boolean>("window-away", cb),
  callPoll: wrap((after: number) => backend().callPoll(after)),
  callStart: wrap((username: string) => backend().callStart(username)),
  callAccept: wrap((id: number) => backend().callAccept(id)),
  callLeave: wrap((id: number) => backend().callLeave(id)),
  callSignal: wrap((id: number, to: string, kind: CallSignalKind, sdp: string) => backend().callSignal(id, to, kind, sdp)),
  callSetActive: wrap((active: boolean) => backend().callSetActive(active)),
  callAnnounce: wrap((from: string) => backend().callAnnounce(from)),
  callPttKey: wrap((key: string | null) => backend().callPttKey(key)),
  callEscalate: wrap((id: number) => backend().callEscalate(id)),
  callToken: wrap((id: number) => backend().callToken(id)),
  voiceJoin: wrap((channel: number) => backend().voiceJoin(channel)),
  voiceLeave: wrap((channel: number) => backend().voiceLeave(channel)),
  voicePoll: wrap((channel: number, after: number) => backend().voicePoll(channel, after)),
  voiceSignal: wrap((channel: number, to: string, kind: CallSignalKind, sdp: string) => backend().voiceSignal(channel, to, kind, sdp)),
  voiceEscalate: wrap((channel: number) => backend().voiceEscalate(channel)),
  voiceToken: wrap((channel: number) => backend().voiceToken(channel)),
  onPtt: (cb: (down: boolean) => void) => listen<boolean>("ptt", cb),
  diagnose: wrap((kind: TargetKind, id: string, lines: string[]) => backend().diagnose(kind, id, lines)),
  diagExport: wrap((kind: TargetKind, id: string, lines: string[], names: string[], dest: string) => backend().diagExport(kind, id, lines, names, dest)),
  saveZip: wrap((defaultName: string) => backend().saveZip(defaultName)),
  /** Asks where to save a plain text file (the report). */
  ramAdvice: wrap((kind: TargetKind, id: string) => backend().ramAdvice(kind, id)),
  serverSetRam: wrap((id: string, ramMb: number) => backend().serverSetRam(id, ramMb)),
  listInstances: wrap(() => backend().listInstances()),
  createInstance: wrap((n: NewInstance) => backend().createInstance(n)),
  deleteInstance: wrap((id: string) => backend().deleteInstance(id)),
  updateInstance: wrap((id: string, patch: InstancePatch) => backend().updateInstance(id, patch)),
  systemRamMb: wrap(() => backend().systemRamMb()),
  play: wrap((instanceId: string, username: string, online?: boolean, server?: string) => backend().play(instanceId, username, online, server)),
  killGame: wrap(() => backend().killGame()),
  setLowPower: wrap((enabled: boolean) => backend().setLowPower(enabled)),
  /** Release ids the loader can run on (all of them without one), newest first; a static list if the manifest is unreachable. */
  listVersions: async (loader?: Loader): Promise<string[]> => {
    try {
      const v = await backend().listVersions(loader);
      return v.length > 0 ? v : FALLBACK_VERSIONS;
    } catch {
      return FALLBACK_VERSIONS;
    }
  },
  listLoaderVersions: wrap((loader: Loader, mcVersion: string) => backend().listLoaderVersions(loader, mcVersion)),
  setGameSettings: wrap((s: GameSettingsPayload) => backend().setGameSettings(s)),
  /** Resolves when the path is valid (or empty = automatic); rejects with `java_not_found` (no such file) or `java_invalid` (it exists but is not a working Java). */
  validateJava: wrap((path: string) => backend().validateJava(path)),
  /** Native folder/file picker; null when cancelled. */
  pick: wrap((kind: "folder" | "file", current: string, extensions?: string[]) =>
    backend().pick(kind, current, extensions)),
  /** Native "save as" dialog for a .litoralpack; null when cancelled. */
  saveAs: wrap((defaultName: string) => backend().saveAs(defaultName)),
  exportInstance: wrap((instanceId: string, dest: string, includeWorlds: boolean, includePersonal: boolean) =>
    backend().exportInstance(instanceId, dest, includeWorlds, includePersonal)),
  perfRecommend: wrap((id: string) => backend().perfRecommend(id)),
  perfApply: wrap((id: string, profile: PerfProfile | null) => backend().perfApply(id, profile)),
  backupWorlds: wrap((id: string) => backend().backupWorlds(id)),
  backupList: wrap((id: string) => backend().backupList(id)),
  backupCreate: wrap((id: string, world: string) => backend().backupCreate(id, world)),
  backupRestore: wrap((id: string, backup: string) => backend().backupRestore(id, backup)),
  backupDelete: wrap((id: string, backup: string) => backend().backupDelete(id, backup)),
  serverList: wrap(() => backend().serverList()),
  setBackgroundPrefs: wrap((closeToTray: boolean, notify: boolean, language: string) => backend().setBackgroundPrefs(closeToTray, notify, language)),
  serversPrepareUpdate: wrap(() => backend().serversPrepareUpdate()),
  serverSetAutoRestart: wrap((id: string, enabled: boolean) => backend().serverSetAutoRestart(id, enabled)),
  serverStats: wrap((id: string) => backend().serverStats(id)),
  serverPlayerAction: wrap((id: string, action: PlayerAction, name: string) => backend().serverPlayerAction(id, action, name)),
  serverBackupNow: wrap((id: string) => backend().serverBackupNow(id)),
  serverSetBackupHours: wrap((id: string, hours: number) => backend().serverSetBackupHours(id, hours)),
  serverCreate: wrap((p: NewServerParams) => backend().serverCreate(p)),
  serverDelete: wrap((id: string) => backend().serverDelete(id)),
  serverStart: wrap((id: string) => backend().serverStart(id)),
  serverSyncMods: wrap((id: string, instanceId: string | null) => backend().serverSyncMods(id, instanceId)),
  serverStop: wrap((id: string) => backend().serverStop(id)),
  serverKill: wrap((id: string) => backend().serverKill(id)),
  serverAccessGet: wrap((id: string) => backend().serverAccessGet(id)),
  serverAccessSet: wrap((id: string, whitelistEnabled: boolean, whitelist: string[], ops: string[]) => backend().serverAccessSet(id, whitelistEnabled, whitelist, ops)),
  serverCommand: wrap((id: string, line: string) => backend().serverCommand(id, line)),
  serverLogs: wrap((id: string) => backend().serverLogs(id)),
  /** Opens a tunnel to the server's port and returns the address friends use. */
  serverShare: wrap((id: string) => backend().serverShare(id)),
  serverUnshare: wrap(() => backend().serverUnshare()),
  sharedList: wrap(() => backend().sharedList()),
  sharedPreview: wrap((id: string) => backend().sharedPreview(id)),
  /** Uploads a server and invites a friend. */
  sharedShare: wrap((id: string, username: string) => backend().sharedShare(id, username)),
  sharedSync: wrap((id: string) => backend().sharedSync(id)),
  sharedResolve: wrap((id: string, choice: SharedChoice) => backend().sharedResolve(id, choice)),
  sharedJoin: wrap((sharedId: string, acceptEula: boolean) => backend().sharedJoin(sharedId, acceptEula)),
  sharedRemoveMember: wrap((sharedId: string, username: string) => backend().sharedRemoveMember(sharedId, username)),
  sharedStop: wrap((id: string) => backend().sharedStop(id)),
  onSharedProgress: (cb: (p: SharedProgress) => void) => listen<SharedProgress>("shared-progress", cb),
  onServerLog: (cb: (l: ServerLog) => void) => listen<ServerLog>("server-log", cb),
  onServerState: (cb: (e: ServerStateEvent) => void) => listen<ServerStateEvent>("server-state", cb),
  litoralStatus: wrap(() => backend().litoralStatus()),
  /** PNG data URL of the signed-in account's skin, or null. */
  litoralSkin: wrap(() => backend().litoralSkin()),
  /** Friends and requests; null when nobody is signed in with a Litoral account. */
  friendsList: wrap(() => backend().friendsList()),
  /** "pending", or "accepted" when they had already asked you. */
  friendsRequest: wrap((username: string) => backend().friendsRequest(username)),
  friendsRespond: wrap((id: number, accept: boolean) => backend().friendsRespond(id, accept)),
  /** Removes a friend or cancels a request you sent. */
  friendsRemove: wrap((username: string) => backend().friendsRemove(username)),
  friendsPresence: wrap((status: string, activity: string | null) => backend().friendsPresence(status, activity)),
  /** Opens a tunnel to the world you opened to LAN (the port the game shows) and returns the address friends use. */
  /** What a hosting friend runs, compared with this PC's instances. */
  friendJoinCheck: wrap((username: string) => backend().friendJoinCheck(username)),
  friendJoinAddress: wrap((username: string) => backend().friendJoinAddress(username)),
  friendJoinPrepare: wrap((manifest: JoinManifest, instanceId: string | null) => backend().friendJoinPrepare(manifest, instanceId)),
  worldShare: wrap((port: number) => backend().worldShare(port)),
  worldUnshare: wrap(() => backend().worldUnshare()),
  /** Friends' invitations to their open worlds. */
  gameInvites: wrap(() => backend().gameInvites()),
  gameInviteSend: wrap((username: string, address: string, world: string | null) => backend().gameInviteSend(username, address, world)),
  gameInviteDismiss: wrap((id: number) => backend().gameInviteDismiss(id)),
  /** `server` can be just a domain. The password is sent once and never stored. */
  litoralLogin: wrap(signingIn),
  /** Status or news of the account server; no session needed. */
  litoralPublic: wrap((server: string, what: "status" | "news") => backend().litoralPublic(server, what)),
  litoralLogout: wrap(() => backend().litoralLogout()),
  mrSearch: wrap((p: CfSearchParams) => backend().mrSearch(p)),
  mrListVersions: wrap((project: string, mcVersion?: string, loader?: Loader) => backend().mrListVersions(project, mcVersion, loader)),
  mrInstall: wrap((instanceId: string, project: string, version: string | undefined, kind: CfKind) => backend().mrInstall(instanceId, project, version, kind)),
  mrInstallModpack: wrap((project: string, version?: string, name?: string) => backend().mrInstallModpack(project, version, name)),
  mrListInstalled: wrap((instanceId: string, checkUpdates: boolean) => backend().mrListInstalled(instanceId, checkUpdates)),
  mrRemove: wrap((instanceId: string, project: string) => backend().mrRemove(instanceId, project)),
  chatSend: wrap((username: string, text: string, replyTo: number | null, clientId: string, retry: boolean) =>
    backend().chatSend(username, text, replyTo, clientId, retry)),
  chatConversation: wrap((username: string, after: number) => backend().chatConversation(username, after)),
  chatReact: wrap((username: string, id: number, emoji: string, on: boolean) => backend().chatReact(username, id, emoji, on)),
  chatTyping: wrap((username: string) => backend().chatTyping(username)),
  chatUpload: wrap((file: ChatUpload, bytes: Uint8Array, onProgress: (sent: number, total: number) => void) => backend().chatUpload(file, bytes, onProgress)),
  /** The bytes of an attachment. */
  chatFile: wrap((id: number) => backend().chatFile(id)),
  /** Saves an attachment through the system dialog; false when cancelled. */
  chatFileSave: wrap((id: number, name: string) => backend().chatFileSave(id, name)),
  chatInbox: wrap(() => backend().chatInbox()),
  communityDetail: wrap((id: number) => backend().communityDetail(id)),
  communityMessages: wrap((channelId: number, after: number) => backend().communityMessages(channelId, after)),
  communityAction: wrap((action: CommunityAction) => backend().communityAction(action)),
  sharePreview: wrap((instanceId: string) => backend().sharePreview(instanceId)),
  shareSend: wrap((instanceId: string, username: string) => backend().shareSend(instanceId, username)),
  shareInstall: wrap((recipe: SharedInstance) => backend().shareInstall(recipe)),
  skinGet: wrap(() => backend().skinGet()),
  skinSet: wrap((path: string, model: "classic" | "slim") => backend().skinSet(path, model)),
  skinRemove: wrap(() => backend().skinRemove()),
  cfKeyStatus: wrap(() => backend().cfKeyStatus()),
  /** Validates online and stores the key in the backend. The key never touches web storage. */
  cfSetKey: wrap((key: string) => backend().cfSetKey(key)),
  cfSearch: wrap((p: CfSearchParams) => backend().cfSearch(p)),
  cfListFiles: wrap((projectId: number, mcVersion?: string, loader?: Loader) =>
    backend().cfListFiles(projectId, mcVersion, loader)),
  cfInstallMod: wrap((instanceId: string, projectId: number, fileId?: number) =>
    backend().cfInstallMod(instanceId, projectId, fileId)),
  cfRemoveMod: wrap((instanceId: string, projectId: number) => backend().cfRemoveMod(instanceId, projectId)),
  cfListInstalledMods: wrap((instanceId: string) => backend().cfListInstalledMods(instanceId)),
  cfCheckModUpdates: wrap((instanceId: string) => backend().cfCheckModUpdates(instanceId)),
  cfUpdateMods: wrap((instanceId: string, projectIds?: number[]) => backend().cfUpdateMods(instanceId, projectIds)),
  cfListModBackups: wrap((instanceId: string) => backend().cfListModBackups(instanceId)),
  cfRestoreModBackup: wrap((instanceId: string, backupId: string) => backend().cfRestoreModBackup(instanceId, backupId)),
  mrUpdateAll: wrap((instanceId: string) => backend().mrUpdateAll(instanceId)),
  modOrphans: wrap((instanceId: string) => backend().modOrphans(instanceId)),
  packStatus: wrap((instanceId: string) => backend().packStatus(instanceId)),
  packUpdate: wrap((instanceId: string, versionId: string) => backend().packUpdate(instanceId, versionId)),
  installPause: wrap((paused: boolean) => backend().installPause(paused)),
  installCancel: wrap(() => backend().installCancel()),
  serverBackupWorlds: wrap((id: string) => backend().serverBackupWorlds(id)),
  serverBackupList: wrap((id: string) => backend().serverBackupList(id)),
  serverBackupCreate: wrap((id: string, world: string) => backend().serverBackupCreate(id, world)),
  serverBackupRestore: wrap((id: string, backup: string) => backend().serverBackupRestore(id, backup)),
  serverBackupDelete: wrap((id: string, backup: string) => backend().serverBackupDelete(id, backup)),
  cfInstallModpack: wrap((projectId: number, fileId?: number, name?: string) =>
    backend().cfInstallModpack(projectId, fileId, name)),
  cfImportManualFiles: wrap((instanceId: string, dir: string) => backend().cfImportManualFiles(instanceId, dir)),
  importMrpack: wrap((path: string, name?: string) => backend().importMrpack(path, name)),
  /**
   * Opens a link in the system browser, validated by the backend (https and a host it knows; any other https host
   * is confirmed by the backend in a native dialog). Errors: external_url_invalid, external_host_blocked (`<host>`),
   * external_cancelled (the player declined: not a failure), external_open_failed.
   */
  openExternal: wrap((url: string) => backend().openExternal(url)),
  /** Runs the chosen Java with `-version` and resolves its major version. Only on an explicit press, never while typing. */
  probeJavaPath: wrap((path: string) => backend().probeJavaPath(path)),
  getLogs: wrap(() => backend().getLogs()),
  lanPort: wrap(() => backend().lanPort()),
  friendInviteTake: wrap(() => backend().friendInviteTake()),
  friendInviteCreate: wrap((days?: number) => backend().friendInviteCreate(days)),
  friendInvitesList: wrap(() => backend().friendInvitesList()),
  friendInviteRevoke: wrap((id: number) => backend().friendInviteRevoke(id)),
  friendInviteLookup: wrap((code: string) => backend().friendInviteLookup(code)),
  friendInviteRedeem: wrap((code: string) => backend().friendInviteRedeem(code)),
  onFriendInvite: (cb: () => void) => listen<null>("friend-invite", cb),
  onLanPort: (cb: (port: number | null) => void) => listen<number | null>("lan-port", cb),
  importScan: wrap((folder?: string) => backend().importScan(folder)),
  importPreview: wrap((origin: string, path: string) => backend().importPreview(origin, path)),
  importRun: wrap((origin: string, path: string, name?: string) => backend().importRun(origin, path, name)),
  /**
   * "Send log". Nothing is ever sent by itself: `reportPreview` builds a cleaned draft (10 minutes) and
   * returns its exact text; `reportSend` sends THAT draft, only with `consent: true`. Errors (code: detail):
   * report_consent_required, report_draft_expired, report_too_large, report_unsafe, report_offline,
   * report_rate_limited (`retry_after=<seconds>`), report_disabled, report_server_error.
   */
  reportPreview: wrap((args: ReportPreviewArgs) => backend().reportPreview(args)),
  /** The exact text that would be sent for those sections (to copy to the clipboard). `system` is always in. */
  reportText: wrap((draftId: string, include: ReportSectionName[], comment?: string) => backend().reportText(draftId, include, comment)),
  /** Same text, saved through the backend's own save dialog. Resolves `false` when the player cancelled. */
  reportSaveFile: wrap((draftId: string, include: ReportSectionName[], comment: string | undefined) => backend().reportSaveFile(draftId, include, comment)),
  reportSend: wrap((args: ReportSendArgs) => backend().reportSend(args)),
  /** Reports this computer sent, newest first. The key to erase them never leaves the backend. */
  reportList: wrap(() => backend().reportList()),
  /** Asks the server to erase the report and forgets it here. An already-expired one is forgotten too. */
  reportErase: wrap((code: string) => backend().reportErase(code)),
  /** Catalog of Rust clients. Never fails for lack of network (it falls back to the built-in list); `refresh` asks for a fresh copy now. */
  rustCatalog: wrap((refresh?: boolean) => backend().rustCatalog(refresh)),
  rustListVersions: wrap((client: string) => backend().rustListVersions(client)),
  rustStatus: wrap((client: string) => backend().rustStatus(client)),
  /** Pause and cancel are `ipc.installPause` / `ipc.installCancel`, like any other download. Progress: `onRustInstallProgress`. */
  rustInstall: wrap((client: string) => backend().rustInstall(client)),
  /**
   * Installs the client again over a damaged copy (button "Reinstall client"). Same `onRustInstallProgress`
   * events, pause and cancel as `rustInstall`. Resolves `{state:"installed"}`. Errors: `rust_client_in_use`
   * (an instance using the client is running), `rust_install_busy`, plus the install errors. A failure leaves
   * the old copy untouched.
   */
  rustReinstall: wrap((client: string) => backend().rustReinstall(client)),
  onRustInstallProgress: (cb: (p: RustInstallProgress) => void) => listen<RustInstallProgress>("rust-install-progress", cb),
  screenshotsList: wrap((instanceId: string) => backend().screenshotsList(instanceId)),
  screenshotThumbnail: wrap((instanceId: string, name: string) => backend().screenshotThumbnail(instanceId, name)),
  screenshotImage: wrap((instanceId: string, name: string) => backend().screenshotImage(instanceId, name)),
  screenshotDelete: wrap((instanceId: string, name: string) => backend().screenshotDelete(instanceId, name)),
  screenshotsOpen: wrap((instanceId: string) => backend().screenshotsOpen(instanceId)),
  runningInstance: wrap(() => backend().runningInstance()),
  onLaunchProgress: (cb: (p: LaunchProgress) => void) => listen<LaunchProgress>("launch-progress", cb),
  onGameLog: (cb: (l: GameLog) => void) => listen<GameLog>("game-log", cb),
  onGameExit: (cb: (e: GameExit) => void) => listen<GameExit>("game-exit", cb),
  onJavaPrefetch: (cb: (e: JavaPrefetch) => void) => listen<JavaPrefetch>("java-prefetch", cb),
  onInstallProgress: (cb: (p: InstallProgress) => void) => listen<InstallProgress>("install-progress", cb),
};

/* ------------------------------------------------------------------ */
/* Local preferences (settings + offline accounts)                     */
/* ------------------------------------------------------------------ */

const SETTINGS_KEY = "mcl.settings.v1";
const ACCOUNTS_KEY = "mcl.accounts.v1";
const USE_LITORAL_KEY = "mcl.useLitoral.v1";
const LITORAL_SERVER_KEY = "mcl.litoralServer.v1";

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? ({ ...fallback, ...JSON.parse(raw) } as T) : fallback;
  } catch {
    return fallback;
  }
}

export const prefs = {
  loadSettings: (): AppSettings => readJson(SETTINGS_KEY, DEFAULT_SETTINGS),
  saveSettings: (s: AppSettings): void => {
    try {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
    } catch {
      /* storage unavailable: settings stay in memory */
    }
  },
  loadAccounts: (): Accounts => readJson<Accounts>(ACCOUNTS_KEY, { active: "", list: [] }),
  loadUseLitoral: (): boolean => window.localStorage.getItem(USE_LITORAL_KEY) === "1",
  saveUseLitoral: (on: boolean): void => {
    try {
      window.localStorage.setItem(USE_LITORAL_KEY, on ? "1" : "0");
    } catch {
      /* ignore */
    }
  },
  /** The server address is not a secret; remembering it saves retyping after a sign-out. */
  loadLitoralServer: (): string => window.localStorage.getItem(LITORAL_SERVER_KEY) ?? "",
  clearLitoralServer: (): void => {
    try {
      window.localStorage.removeItem(LITORAL_SERVER_KEY);
    } catch {
      /* ignore */
    }
  },
  saveLitoralServer: (v: string): void => {
    try {
      window.localStorage.setItem(LITORAL_SERVER_KEY, v);
    } catch {
      /* ignore */
    }
  },
  saveAccounts: (a: Accounts): void => {
    try {
      window.localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(a));
    } catch {
      /* ignore */
    }
  },
};
