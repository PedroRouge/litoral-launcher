export type Loader = "vanilla" | "fabric" | "quilt" | "forge" | "neoforge";
export type SceneId = "atm" | "forest" | "castle" | "gear" | "plain";

export interface Instance {
  id: string;
  name: string;
  /** Long name shown as the hero eyebrow, e.g. "All the Mods 10". */
  fullName: string;
  mcVersion: string;
  loader: Loader;
  /** Pinned loader build; null = newest stable. */
  loaderVersion: string | null;
  modCount: number;
  playtimeMin: number;
  /** Epoch ms or null when never played. */
  lastPlayedAt: number | null;
  ramMb: number;
  /** Performance profile applied to this instance; absent = memory set by hand. */
  perfProfile?: PerfProfile | null;
  scene: SceneId;
  /** What runs the game. Absent = "java" (instances from before the Rust client). */
  runtime?: Runtime;
  /** Rust instances: id of the catalog client that plays them. */
  rustClient?: string | null;
}

export type PerfProfile = "light" | "balanced" | "max";

export interface PerfRec {
  profile: PerfProfile;
  ramMb: number;
  preset: "aikar" | "zgc";
}

export interface WorldBackup {
  id: string;
  world: string;
  reason: "manual" | "auto" | "before-restore" | "before-sync";
  /** Unix seconds */
  created: number;
  size: number;
  /** Some files were open in the game and are not in the copy. */
  partial?: boolean;
}

export interface JavaPrefetch {
  state: "installing" | "done" | "error";
  major: number;
  message: string;
}

export interface NewInstance {
  name: string;
  mcVersion: string;
  loader: Loader;
  /** Omit or "" = Latest stable. */
  loaderVersion?: string;
  ramMb: number;
  /** Omit = "java". "rust" needs `rustClient`, is always vanilla and takes no loader or memory. */
  runtime?: Runtime;
  rustClient?: string;
}

export type InstancePatch = Partial<Pick<Instance, "name" | "mcVersion" | "loader" | "ramMb">> & {
  /** "" clears the pin (Latest stable); omit to keep it. */
  loaderVersion?: string;
};

export interface LoaderVersion {
  version: string;
  stable: boolean;
}

export type LaunchPhase = "verifying" | "downloading" | "launching" | "running";

export interface LaunchProgress {
  instanceId: string;
  phase: LaunchPhase;
  /** 0..1 */
  progress: number;
  message: string;
  /**
   * Backend stage. Java: loader, libraries, assets, java. Rust client (stable codes to translate):
   * rust-account, rust-client, rust-download, rust-verify, rust-extract, rust-first-start, rust-start.
   */
  stage?: string;
}

export type LogLevel = "info" | "warn" | "error";

export interface GameLog {
  line: string;
  level: LogLevel;
  ts: number;
}

export interface GameExit {
  instanceId: string;
  code: number | null;
  /** Why a Rust client ended badly: a `rust_*` code (see `RustExitReason`). Absent for a clean exit or a Java game. */
  reason?: string;
  /**
   * Facts about `reason` as `key=value` words, never a path or a name: `distro=debian|fedora|suse|arch|other`,
   * `lib=libasound.so.2`, `need=GLIBC_2.38`, `reason=noexec`. Absent when there are none.
   */
  detail?: string;
}

export type JvmPreset = "auto" | "aikar" | "zgc" | "low" | "custom";

export interface AppSettings {
  instancesDir: string;
  javaPath: string;
  jvmPreset: JvmPreset;
  jvmFlags: string;
  /** backdrop blur radius in px */
  blur: number;
  lowPower: boolean;
  /** Download new versions in the background as soon as they are found. */
  autoUpdate: boolean;
  /** Back up worlds that changed when the game closes. */
  autoBackup: boolean;
  /** Closing the window with a server up keeps the launcher in the system tray. */
  closeToTray: boolean;
  /** Windows notifications when a player joins or a server crashes. */
  serverNotifications: boolean;
}

export interface Accounts {
  active: string;
  list: string[];
}

/** The signed-in Litoral account. Tokens stay in the Rust side and never reach the UI. */
export interface Friend {
  username: string;
  online: boolean;
  /** "online", "away" or "offline". */
  status: string;
  activity: string | null;
  /** They are hosting something you can join. */
  joinable?: boolean;
  lastSeen: number | null;
  /** Skin PNG as a `data:` URL; null or missing when they have none (or the server is older). */
  skin?: string | null;
}
/** What a hosting friend runs; travels back to the backend untouched when installing. */
export interface JoinManifest {
  name: string;
  mcVersion: string;
  loader: string;
  loaderVersion: string | null;
  modpack: { source: string; id: string; file: string; name: string } | null;
  mods: { source: string; kind: string; id: string; file: string; name: string; fileName: string; sha1: string | null; modId: string | null }[];
}

export interface JoinCheck {
  address: string;
  manifest: JoinManifest;
  supported: boolean;
  /** The instance best suited to join, with what it lacks; null when a new one is needed. */
  candidate: { instanceId: string; name: string; add: string[]; different: string[]; unavailable: string[]; extra: number } | null;
}

export interface JoinPrepared {
  instanceId: string;
  installed: number;
  blockedFiles: BlockedFile[];
  failedFiles: FailedFile[];
  unavailable: string[];
}

export interface FriendRequest {
  id: number;
  username: string;
  createdAt: number;
  skin?: string | null;
}
export interface FriendsState {
  friends: Friend[];
  incoming: FriendRequest[];
  outgoing: FriendRequest[];
}

/** A friend asking you to join their open world. */
export interface GameInvite {
  id: number;
  from: string;
  address: string;
  world: string | null;
  version: string | null;
}

export interface LitoralAccount {
  name: string;
  uuid: string;
  /** Host of the account server, for display. */
  server: string;
}

/* ------------------------------------------------------------------ */
/* CurseForge                                                          */
/* ------------------------------------------------------------------ */

export type CfKind = "mods" | "modpacks" | "resourcepacks" | "shaders";
export type CfSort = "popularity" | "updated" | "name";

export interface CfProject {
  id: number;
  name: string;
  slug: string;
  summary: string;
  logoUrl: string | null;
  downloadCount: number;
  author: string;
  websiteUrl: string;
  categories: string[];
  classId: number | null;
  /** false: third-party launchers may not download it. */
  allowModDistribution: boolean | null;
}

export interface CfSearchParams {
  kind: CfKind;
  query: string;
  mcVersion?: string;
  loader?: Loader;
  sort?: CfSort;
  page?: number;
}

export interface CfSearchResult {
  projects: CfProject[];
  total: number;
}

export type CfReleaseType = "release" | "beta" | "alpha";

export interface CfFile {
  id: number;
  projectId: number;
  displayName: string;
  fileName: string;
  releaseType: CfReleaseType;
  gameVersions: string[];
  downloadable: boolean;
  date: string;
  dependencies: Array<{ projectId: number; relation: string }>;
  fileLength: number;
}

export interface InstalledMod {
  projectId: number;
  fileId: number;
  fileName: string;
  projectName: string;
  autoDependency: boolean;
  folder: string;
}

export interface BlockedFile {
  projectId: number;
  fileId: number;
  name: string;
  fileName: string;
  websiteUrl: string;
  folder: string;
}

export interface FailedFile {
  projectId: number;
  fileId: number;
  name: string;
  reason: string;
}

export interface ModUpdate {
  projectId: number;
  projectName: string;
  folder: string;
  currentFileId: number;
  currentFileName: string;
  newFileId: number;
  newFileName: string;
  newDisplayName: string;
  newReleaseType: "release" | "beta" | "alpha";
  newDate: string;
}

export interface ModUpdateOutcome {
  projectId: number;
  projectName: string;
  updated: boolean;
  reason: string | null;
}

export interface ModUpdateResult {
  outcomes: ModUpdateOutcome[];
  backupId: string | null;
  blockedFiles: BlockedFile[];
}

export interface ModBackup {
  id: string;
  createdMs: number;
  reason: "update" | "remove";
  /** Display names of the saved mods. */
  names: string[];
}

export interface MrUpdateResult {
  updated: string[];
  failed: string[];
  backupId: string | null;
}

/** A dependency nothing needs any more. */
export interface Orphan {
  source: CatalogSource;
  id: string;
  name: string;
}

export interface PackStatus {
  name: string;
  version: string;
  /** False for packs imported from a file or installed before updates were supported. */
  updatable: boolean;
  available: { versionId: string; name: string } | null;
}

export interface PackUpdateResult {
  version: string;
  added: number;
  updated: number;
  removed: number;
  /** Files left alone because the player changed them. */
  kept: string[];
  blockedFiles: BlockedFile[];
  backupId: string | null;
  worldBackups: number;
}

export interface ModInstallResult {
  installed: InstalledMod[];
  blockedFiles: BlockedFile[];
  failedFiles: FailedFile[];
  unresolvedDependencies: number[];
}

export interface ModpackInstallResult {
  instance: Instance;
  packName: string;
  packVersion: string;
  installed: number;
  total: number;
  blockedFiles: BlockedFile[];
  failedFiles: FailedFile[];
  /** JVM flags of an imported .litoralpack that were not applied (they could run code). */
  droppedJvmArgs?: string[];
}

/** Instances of other launchers (`import_scan` / `import_preview` / `import_run`). */
export type ImportSource = "prism" | "multimc" | "curseforge" | "modrinth";
export type ImportProblem = "no_version" | "unsupported_loader" | "invalid_metadata";

export interface ImportCandidate {
  source: ImportSource;
  name: string;
  /** Empty when the version could not be read. */
  mcVersion: string;
  loader: Loader;
  loaderVersion: string | null;
  /** The instance folder over there; together with `origin` it identifies the candidate. */
  path: string;
  /** The folder that was scanned: send it back unchanged. */
  origin: string;
  ramMb: number | null;
  /** Set when it cannot be imported. */
  problem: ImportProblem | null;
}

export interface ImportScan {
  candidates: ImportCandidate[];
  /** Launcher data that could not be read. */
  warnings: string[];
}

export interface ImportPreview {
  files: number;
  bytes: number;
  freeBytes: number | null;
  enoughSpace: boolean;
  worlds: number;
  mods: number;
  /** Links that will not be copied. */
  skipped: string[];
}

export interface ImportResult {
  instance: Instance;
  files: number;
  bytes: number;
  skipped: string[];
}

export interface Screenshot {
  name: string;
  size: number;
  /** Unix seconds. */
  taken: number;
}

export interface ManualImportResult {
  imported: InstalledMod[];
  remaining: BlockedFile[];
}

export type InstallStage = "pack" | "instance" | "mods" | "overrides" | "update" | "export" | "import" | "java" | "server" | "loader" | "configs" | "rust" | "done";

export interface InstallProgress {
  instanceId: string | null;
  stage: InstallStage;
  /** 0..1 */
  progress: number;
  message: string;
}

export interface ExportSummary {
  path: string;
  files: number;
  bytes: number;
}

export type ServerStatus = "stopped" | "preparing" | "starting" | "running" | "stopping" | "saving" | "restarting";

export interface ServerInfo {
  id: string;
  name: string;
  mcVersion: string;
  ramMb: number;
  port: number;
  litoralOnly: boolean;
  maxPlayers: number;
  status: ServerStatus;
  loader: Loader;
  /** Paper and Purpur run plugins; their `loader` is "vanilla". */
  software?: ServerSoftware;
  /** Build of the Paper or Purpur jar. */
  softwareBuild?: number | null;
  /** Client-only mods of the source instance that the server does not have. */
  skippedMods: string[];
  /** Instance whose mods this server follows; missing for servers made before that was saved. */
  sourceInstanceId: string | null;
  /** Mods of that instance still waiting to be downloaded by hand. */
  pendingMods: string[];
  /** Public address once a tunnel was opened to it. */
  address: string | null;
  /** Start it again when it crashes. */
  autoRestart: boolean;
  /** Hours between automatic world copies; 0 = off. */
  backupHours: number;
  /** Set when the server is shared with friends. */
  sharedId?: string | null;
  /** It kept running while the launcher was closed or updating. */
  resumed?: boolean;
  /** Up, but the launcher cannot type into it: it can only be force stopped. */
  consoleLost?: boolean;
}

export type PlayerAction = "kick" | "op" | "deop";

export interface ServerStats {
  players: { name: string; op: boolean }[];
  /** Resident memory of the Java process, when it can be read. */
  memoryMb: number | null;
  uptimeMs: number;
  /** Only on Minecraft 1.20.3+, where `tick query` exists. */
  tickMs: number | null;
  tps: number | null;
  /** "Can't keep up" warnings of the last ten minutes. */
  lagWarnings: number;
  lastLagMs: number | null;
  lastCopyMs: number | null;
  copyError: string | null;
  copying: boolean;
}

/** What a mod sync changed, by file name. */
export interface SyncReport {
  added: string[];
  updated: string[];
  removed: string[];
  /** Not added: the server already has that mod in a file the launcher did not put there. */
  conflicts: string[];
}

export interface ServerLog {
  serverId: string;
  line: string;
  level: "info" | "warn" | "error";
  ts: number;
}

export interface ServerStateEvent {
  serverId: string;
  status: ServerStatus;
  exitCode: number | null;
}

export interface NewServerParams {
  name: string;
  mcVersion: string;
  ramMb: number;
  litoralOnly: boolean;
  acceptEula: boolean;
  /** Instance whose loader and mods the server is made from; null = plain Minecraft. */
  instanceId: string | null;
  /** Default "vanilla". Paper and Purpur cannot be combined with `instanceId`. */
  software?: ServerSoftware;
  /** Accept a beta or experimental build when there is no stable one. */
  allowExperimental?: boolean;
}

// ----- Modrinth -----

export type CatalogSource = "curseforge" | "modrinth";

export interface MrProject {
  id: string;
  slug: string;
  name: string;
  summary: string;
  author: string;
  downloads: number;
  logoUrl: string | null;
  categories: string[];
  url: string;
}

export interface MrSearchResult {
  projects: MrProject[];
  total: number;
}

export interface MrVersion {
  id: string;
  name: string;
  versionNumber: string;
  releaseType: "release" | "beta" | "alpha";
  date: string;
  gameVersions: string[];
  loaders: string[];
  fileName: string;
  size: number;
}

export interface MrInstallOut {
  installed: string[];
  failed: string[];
}

// ----- chat, sharing, skin -----

export interface SharedMod {
  source: "curseforge" | "modrinth";
  kind: "mods" | "resourcepacks" | "shaders";
  id: string;
  file: string;
  name: string;
}

export interface SharedInstance {
  name: string;
  mcVersion: string;
  loader: string;
  loaderVersion?: string | null;
  mods: SharedMod[];
}

export interface ChatAttachment {
  id: number;
  name: string;
  mime: string;
  size: number;
  durationMs?: number | null;
}

export interface ChatMessage {
  id: number;
  mine: boolean;
  kind: "text" | "instance" | "file";
  createdAt: number;
  text?: string | null;
  instance?: SharedInstance | null;
  replyTo?: number | null;
  /** Text sent along with a file. */
  caption?: string | null;
  attachment?: ChatAttachment | null;
  /** Invitation to a shared server; `text` carries a sentence for older launchers. */
  server?: SharedInvite | null;
  /** Who wrote it; only community channels say it. */
  from?: string;
  /** The sender's own id, echoed only to them; matches what was shown while sending. */
  clientId?: string;
}

export interface ChatReaction {
  messageId: number;
  emoji: string;
  mine: boolean;
}

export interface ChatPage {
  messages: ChatMessage[];
  reactions: ChatReaction[];
  typing: boolean;
  /** Whether the account server can store files. */
  files: boolean;
}

export interface ChatUpload {
  to: string;
  /** A community channel instead of a friend; `to` is then ignored. */
  channel?: number | null;
  name: string;
  mime: string;
  caption?: string | null;
  replyTo?: number | null;
  durationMs?: number | null;
  clientId: string;
  /** A second attempt: the server must not post it twice. */
  retry: boolean;
}

export interface Unread {
  username: string;
  count: number;
  lastId: number;
}

export interface CommunitySummary {
  id: number;
  name: string;
  owner: boolean;
  muted: boolean;
  unread: number;
  lastId: number;
}

export interface CommunityInvite {
  id: number;
  name: string;
  from: string;
}

/** Everything new, asked in one request. */
export interface Inbox {
  unread: Unread[];
  communities: CommunitySummary[];
  invites: CommunityInvite[];
  /** Missing on an older server. */
  server?: import("./server").ServerStatus | null;
  /** When an administrator last reset my password. */
  passwordResetAt?: number | null;
}

export interface CommunityChannel {
  id: number;
  name: string;
  unread: number;
}

export interface CommunityMember {
  username: string;
  owner: boolean;
  me: boolean;
  invited: boolean;
  online: boolean;
  skin?: string | null;
}

/** A voice channel and who is in it right now. */
export interface VoiceChannel {
  id: number;
  name: string;
  /** How long the channel has been in use; null or absent while empty. */
  seconds?: number | null;
  /** Client only: when the channel started, on this computer's clock (ms), fixed when the answer arrived. */
  since?: number;
  members: Array<{ username: string; seconds: number }>;
}

/** Whether the call moved to the relay, there is none, or someone's launcher is too old for it. */
export type Escalation = "moved" | "none" | "outdated";

/** A short pass to the relay, signed by the account server. */
export interface RelayPass {
  url: string;
  token: string;
}

export interface CommunityDetail {
  id: number;
  name: string;
  owner: boolean;
  muted: boolean;
  channels: CommunityChannel[];
  /** Missing from servers that predate voice channels. */
  voice?: VoiceChannel[];
  members: CommunityMember[];
}

export interface ChannelPage {
  messages: ChatMessage[];
  reactions: ChatReaction[];
  /** Who is typing. */
  typing: string[];
  files: boolean;
}

export type CommunityAction =
  | { kind: "create"; name: string }
  | { kind: "rename"; id: number; name: string }
  | { kind: "delete"; id: number }
  | { kind: "invite"; id: number; username: string }
  | { kind: "respond"; id: number; accept: boolean }
  | { kind: "leave"; id: number }
  | { kind: "kick"; id: number; username: string }
  | { kind: "mute"; id: number; on: boolean }
  | { kind: "createChannel"; id: number; name: string }
  | { kind: "renameChannel"; channelId: number; name: string }
  | { kind: "deleteChannel"; channelId: number }
  | { kind: "send"; channelId: number; text: string; replyTo: number | null; clientId: string; retry: boolean }
  | { kind: "react"; channelId: number; messageId: number; emoji: string; on: boolean }
  | { kind: "typing"; channelId: number }
  | { kind: "createVoice"; id: number; name: string }
  | { kind: "renameVoice"; channelId: number; name: string }
  | { kind: "deleteVoice"; channelId: number };

/** The new ids when something was created. */
export interface CommunityResult {
  id?: number;
  channelId?: number;
}

export interface RecipeBuild {
  recipe: SharedInstance;
  untracked: number;
}

export interface RecipeInstall {
  instanceId: string;
  installed: number;
  failed: string[];
}

export interface SkinInfo {
  model: "classic" | "slim";
  dataUrl: string;
}

export interface ServerAccess {
  whitelistEnabled: boolean;
  whitelist: string[];
  ops: string[];
}

export interface AccessSaved {
  access: ServerAccess;
  /** New names with no account: they were left out. */
  unknown: string[];
  /** `open`: an offline-mode server takes any name, so there is nothing to check. */
  check: "verified" | "unverified" | "open";
}

export interface MrInstalledMod {
  projectId: string;
  versionId: string;
  name: string;
  fileName: string;
  folder: string;
  autoDependency: boolean;
  updateVersionId: string | null;
  updateName: string | null;
}

/** An instance or a hosted server, for diagnosis and memory advice. */
export type TargetKind = "instance" | "server";

export type CrashCause =
  | "eula"
  | "port_in_use"
  | "wrong_java"
  | "memory_too_high"
  | "out_of_memory"
  | "duplicate_mods"
  | "client_only_on_server"
  | "missing_dependency"
  | "incompatible_mods"
  | "missing_channel"
  | "graphics_driver"
  | "corrupt_file";

export interface CrashFinding {
  cause: CrashCause;
  mods: string[];
  requiredBy: string[];
  javaNeeded: number | null;
  evidence: string[];
}

export interface CrashReport {
  findings: CrashFinding[];
  keyLines: string[];
  /** Files that were read. */
  sources: string[];
}

export interface RamAdvice {
  totalMb: number;
  modCount: number;
  currentMb: number;
  recommendedMb: number;
  /** While the partner (client or server) also runs. */
  togetherMb: number;
  budgetMb: number;
  partnerId: string | null;
  partnerName: string | null;
  partnerMb: number | null;
  over: boolean;
}

/* ---------- voice calls (`crates/launcher-core/src/calls.rs`) ---------- */

export interface CallMember {
  username: string;
  state: "ringing" | "joined";
  /** Changes when someone leaves and comes back. */
  joinedAt: number;
}

export interface Call {
  id: number;
  /** `ringing` is an incoming call. */
  state: "ringing" | "joined";
  /** Who invited me; empty when they already left. */
  from: string;
  members: CallMember[];
  /** Since when I am in, in the server's clock (seconds). */
  joinedAt?: number;
  /** The direct connections failed, or the room grew: everyone goes through the relay. */
  sfu?: boolean;
  /** Changes when the relay room is replaced, so everyone reconnects. */
  epoch?: number;
}

export type CallSignalKind = "offer" | "answer";

export interface CallSignal {
  id: number;
  from: string;
  kind: CallSignalKind;
  sdp: string;
}

export interface CallPoll {
  call: Call | null;
  signals: CallSignal[];
  /** The server's clock (seconds), to tell how long each one has been in. */
  now?: number;
}

/** Where the player was when the window was freed (`sleep.rs`). */
export interface UiSnapshot {
  view: string;
  chatPeer: string | null;
  selectedId: string | null;
}

export interface SharedInvite {
  id: string;
  /** Null once the owner stopped sharing it. */
  name: string | null;
  mcVersion: string | null;
  loader: Loader | null;
  size: number;
}

export interface SharedMember {
  username: string;
  me: boolean;
  /** `current`, `waiting` (can download the latest) or `expired` (it has to be sent again). */
  state: "current" | "waiting" | "expired";
}

export interface SharedServer {
  id: string;
  name: string;
  owner: string;
  mine: boolean;
  mcVersion: string;
  loader: Loader;
  version: number;
  size: number;
  runningBy: string | null;
  members: SharedMember[];
}

export interface SharedList {
  items: SharedServer[];
  usage: { stored: number; downloaded: number; downloadLimit: number; worldLimit: number };
}

export interface SharedPreview {
  bytes: number;
  limit: number;
  files: number;
  ownMods: string[];
  catalogMods: number;
  withheld: string[];
}

export interface SharedTransfer {
  version: number;
  /** The files came from a friend instead of going up. */
  downloaded: boolean;
  bytes: number;
  files: number;
  manualMods: string[];
  withheld: string[];
}

export interface SharedJoined {
  serverId: string;
  received: SharedTransfer;
  /** Why the files did not arrive yet. */
  pending: string | null;
}

export type SharedChoice = "theirs" | "mine" | "trust";

export interface SharedProgress {
  /** Local server id, or the shared id while joining. */
  id: string;
  stage: "share-upload" | "share-download" | (string & {});
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
}

// ----- Plugin servers, planned restarts and copies, fixes -----

export type ServerSoftware = "vanilla" | "paper" | "purpur";

/** The build of Paper or Purpur that would be installed for a Minecraft version. */
export interface SoftwareBuild {
  software: ServerSoftware;
  mcVersion: string;
  build: number;
  /** `stable`, `recommended`, `beta`, `alpha` or `experimental`. */
  channel: string;
  /** When false, creating or updating needs `allowExperimental`. */
  stable: boolean;
}

export interface SoftwareUpdate {
  /** False when the server already had the newest build. */
  updated: boolean;
  fromVersion: string;
  fromBuild: number | null;
  toVersion: string;
  toBuild: number;
  channel: string;
  /** Worlds copied before the change. */
  backups: number;
}

export interface ServerPlugin {
  /** File name in `plugins/`; a disabled one ends in `.jar.disabled`. */
  file: string;
  name: string;
  version: string | null;
  enabled: boolean;
  size: number;
}

export type RestartMode = "off" | "daily" | "interval";

export interface ServerSchedule {
  restartMode: RestartMode;
  /** "HH:MM", local time, for `daily`. */
  restartTimes: string[];
  /** 1-168, for `interval`. */
  restartEveryHours: number;
  /** Minutes before a restart at which players are told (1-60, six at most). */
  warnMinutes: number[];
  backupBeforeRestart: boolean;
  /** "HH:MM" times of daily copies, besides `ServerInfo.backupHours`. */
  backupTimes: string[];
  /** Automatic copies kept per world (1-50). */
  keepAuto: number;
  /** 0 = no age limit (up to 365). */
  maxAgeDays: number;
}

export interface ServerScheduleView {
  schedule: ServerSchedule;
  /** Null while the server is stopped or no restart is planned. */
  nextRestartMs: number | null;
  nextBackupMs: number | null;
}

export type FixAction =
  | { kind: "set_memory"; ramMb: number; currentMb: number }
  | { kind: "use_automatic_java" }
  | { kind: "use_java"; major: number }
  | { kind: "reset_jvm_args"; previous: string }
  | { kind: "install_dependency"; modId: string; projectId: string; title: string; versionId: string; version: string }
  | { kind: "enable_mod"; file: string }
  | { kind: "disable_mods"; files: string[] }
  | { kind: "reset_config"; file: string }
  | { kind: "change_port"; from: number; to: number }
  | { kind: "restore_eula" };

export interface CrashFix {
  /** Pass it to `applyFix`. */
  id: string;
  cause: CrashCause;
  action: FixAction;
}

export interface FixResult {
  fix: CrashFix;
  /** Files added or renamed. */
  changed: string[];
}

// ----- Friend invitation links (`friend_invite_*`) -----

export interface NewFriendInvite {
  id: number;
  code: string;
  /** `<site>/i/<code>`: what people share. */
  url: string;
  link: string;
  /** Unix seconds, like every time below. */
  expiresAt: number;
}

export interface SentFriendInvite {
  id: number;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  usedBy: string | null;
}

export interface FriendInviteInfo {
  inviter: { username: string; skin: string | null };
  hosting: boolean;
  relation: "anonymous" | "self" | "friends" | "none";
  used: boolean;
  expiresAt: number;
}

export interface FriendInviteRedeemed {
  status: string;
  username: string;
  already: boolean;
}

/* ------------------------------------------------------------------ */
/* Rust client                                                         */
/* ------------------------------------------------------------------ */

export type Runtime = "java" | "rust";

/** A text in both languages of the launcher; show `es` or `en` by the interface language. */
export interface LocalizedText {
  es: string;
  en: string;
}

export type RustStability = "experimental" | "beta";

/**
 * How well the client plays a Minecraft version:
 * `native` = the protocol it was written for, `translated` = through a protocol translation (rough edges),
 * `untested` = listed by the client, nobody tried it yet.
 */
export type RustSupport = "native" | "translated" | "untested";

export interface RustVersion {
  mc: string;
  support: RustSupport;
  caveat: LocalizedText | null;
}

export interface RustClientInfo {
  id: string;
  name: string;
  license: string;
  homepage: string;
  sourceUrl: string | null;
  basedOn: string | null;
  tag: string;
  stability: RustStability;
  /** Plays only with a Litoral account: Litoral servers and LAN worlds. Always true today. */
  needsLitoralAccount: boolean;
  /** A build for this computer's system is published. */
  available: boolean;
  /** Bytes to download for this computer. */
  sizeBytes: number | null;
  /**
   * Optional, shown in the download confirmation when the backend sends them: the SHA-256 the catalog pins for this
   * computer's build and the https address it is downloaded from. Without them the confirmation names the repository.
   */
  sha256?: string | null;
  buildUrl?: string | null;
  /** Newest first. */
  versions: RustVersion[];
  notes: LocalizedText | null;
}

/** `embedded` = the list built into the launcher, `cache` = a saved copy, `remote` = fresh, `local` = a development file. */
export type RustCatalogSource = "embedded" | "cache" | "remote" | "local";

export interface RustCatalog {
  clients: RustClientInfo[];
  source: RustCatalogSource;
  /** The copy shown is older than it should be because it could not be refreshed ("catalog not updated"). */
  stale: boolean;
  /** ISO date of the catalog. */
  updated: string;
}

/**
 * `notInstalled` = download needed. `unsupported` = no build for this system. `unavailable` = the catalog
 * lists the client but nothing is published yet (today's state: show it as "coming soon").
 */
export type RustInstallStatus =
  | { state: "notInstalled" }
  | { state: "installed"; tag: string }
  | { state: "unsupported" }
  | { state: "unavailable" };

/** Event `rust-install-progress`. */
export interface RustInstallProgress {
  client: string;
  phase: "download" | "verify" | "extract" | "done";
  received: number;
  total: number;
  /** 0..1, monotonic. */
  progress: number;
  message: string;
}

/** `GameExit.reason` values of the Rust client. Texts are in `errorText.ts` under the same codes. */
export type RustExitReason =
  | "rust_no_vulkan"
  | "rust_missing_library"
  | "rust_early_exit"
  | "rust_crashed"
  | "rust_spawn_failed"
  | "rust_assets_download_failed"
  | "rust_glibc_too_old"
  | "rust_no_display";

/* ------------------------------------------------------------------ */
/* Send log (failure report)                                           */
/* ------------------------------------------------------------------ */

export type ReportScope = { kind: "instance"; id: string } | { kind: "launcher" };

export type ReportSectionName = "system" | "launcher_log" | "game_log" | "crash";

export interface ReportSystem {
  launcherVersion: string;
  os: "windows" | "linux" | "macos" | string;
  osVersion?: string;
  arch: string;
  distro?: string;
  session?: "wayland" | "x11" | "none";
  pkg?: "appimage" | "deb" | "rpm" | "exe" | "dev";
  gpu?: string;
  lang: "es" | "en";
  kind: "rust" | "java" | "launcher";
  reason?: string;
  exitCode?: number;
  mcVersion?: string;
  clientTag?: string;
}

export interface ReportSection {
  name: ReportSectionName;
  label: LocalizedText;
  lines: number;
  bytes: number;
  /** Cleaned text, exactly what is sent. */
  text: string;
  included: boolean;
}

export interface ReportPreview {
  draftId: string;
  /** ms epoch; the draft lives 10 minutes. */
  expiresAt: number;
  system: ReportSystem;
  /** `system` first (always sent); empty sections are not listed. */
  sections: ReportSection[];
  totalBytes: number;
  maxBytes: number;
  /** How many things were removed from the text. */
  redactions: number;
}

export interface ReportPreviewArgs {
  scope: ReportScope;
  /** A `rust_*` code of the exit that led here. */
  reason?: string;
  exitCode?: number;
  /** Language of the player (default "es"). */
  lang?: "es" | "en";
  /** Lines of the console as the window shows them (`[launcher]` ones become the launcher log). */
  lines?: string[];
}

export interface ReportSendArgs {
  draftId: string;
  /** Sections to send besides `system` (always sent). */
  include: ReportSectionName[];
  /** At most 500 characters; cleaned before it goes. */
  comment?: string;
  /** Must be true: the box the player ticks. */
  consent: boolean;
}

/** The key to erase a report never reaches the interface. */
export interface ReportReceipt {
  /** `LR-XXXXXXXX` */
  code: string;
  retentionDays: number;
  sentAt: number;
  canErase: boolean;
}

/** Error codes of the report commands (`code: detail`). Texts in `errorText.ts`. */
export type ReportErrorCode =
  | "report_consent_required"
  | "report_draft_expired"
  | "report_too_large"
  | "report_unsafe"
  | "report_offline"
  | "report_rate_limited"
  | "report_disabled"
  | "report_server_error";
