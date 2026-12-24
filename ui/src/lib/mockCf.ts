/**
 * Browser-only CurseForge mock. Mirrors the Tauri commands (same shapes, same error codes)
 * so every state of the catalog UI can be reviewed without the Rust side.
 *
 * Dev hooks (all dev-only):
 *  - `sessionStorage.mockCfKey = "saved" | "env"` pre-configures a key (a flag, never the key).
 *  - `window.__mockFail = { cf_search: "curseforge_unavailable: down" }` rejects a command.
 *  - Keys starting with "bad" or shorter than 20 chars are rejected as invalid.
 *  - Special projects: 9001 blocks third-party downloads, 9002 fails a download, 9003 has an
 *    unresolved dependency, 9004 has no compatible file; modpack 8001 has blocked files,
 *    8002 is closed for distribution, 8003 has no files.
 */
import type {
  BlockedFile,
  CfFile,
  CfProject,
  CfSearchParams,
  CfSearchResult,
  Instance,
  InstallProgress,
  InstalledMod,
  Loader,
  ManualImportResult,
  ModInstallResult,
  ModpackInstallResult,
} from "./types";

export interface MockDeps {
  emit: (event: string, payload: InstallProgress) => void;
  getInstances: () => Instance[];
  setInstances: (list: Instance[]) => void;
  isRunning: (id: string) => boolean;
  devFail: (cmd: string) => void;
  delay: (ms: number) => Promise<void>;
  /** A slice of an install: honours pause and cancel. */
  step: (ms: number) => Promise<void>;
  beginInstall: () => void;
}

export const MOCK_PAGE_SIZE = 12;

const LOADER_TAG: Record<Loader, string> = { vanilla: "", fabric: "Fabric", quilt: "Quilt", forge: "Forge", neoforge: "NeoForge" };

/** Flat pixel-ish tile; hue range is kept warm-to-green so mock art never reads as a violet gradient. */
function logo(seed: number): string {
  const hue = [28, 46, 92, 142, 160, 18, 120, 74][seed % 8]!;
  const c1 = `hsl(${hue} 42% 38%)`;
  const c2 = `hsl(${hue} 46% 56%)`;
  const cells: string[] = [];
  for (let i = 0; i < 16; i++) {
    const on = ((seed * 2654435761) >>> (i % 24)) & 1;
    if (on) cells.push(`<rect x="${(i % 4) * 16}" y="${Math.floor(i / 4) * 16}" width="16" height="16" fill="${c2}"/>`);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${c1}"/>${cells.join("")}</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

type Seed = [id: number, name: string, author: string, summary: string, downloads: number, cats: string[]];

const MODS: Seed[] = [
  [238222, "Just Enough Items (JEI)", "mezz", "View items and recipes in game, with bookmarks and quick lookups for every mod you have installed.", 412_300_000, ["API and Library", "Utility"]],
  [306612, "Fabric API", "modmuss50", "Essential hooks for modding with Fabric. Required by most Fabric mods.", 301_900_000, ["API and Library"]],
  [361402, "Sodium", "jellysquid3", "A modern rendering engine for Minecraft that greatly improves frame rates and reduces stutter.", 88_400_000, ["Performance", "Client"]],
  [250398, "Create", "simibubi", "Aesthetic technology that empowers the player: kinetic contraptions, trains, belts and gears.", 71_200_000, ["Technology", "Automation"]],
  [32274, "JourneyMap", "techbrew", "Real-time mapping in game or in a web browser as you explore.", 183_000_000, ["Map and Information"]],
  [60089, "Mouse Tweaks", "YaLTeR", "Enhances inventory management by adding various additional mouse functions.", 169_500_000, ["Utility"]],
  [257814, "Iris Shaders", "coderbot", "A modern shaders mod compatible with existing OptiFine shader packs.", 62_100_000, ["Client", "Performance"]],
  [308702, "Xaero's Minimap", "xaero96", "Displays the nearby world terrain, players, mobs and entities in the corner of the screen.", 94_800_000, ["Map and Information"]],
  [455508, "Farmer's Delight", "vectorwing", "Expands upon farming and cooking, adding new crops, tools and a meal system.", 52_700_000, ["Food", "Farming"]],
  [348521, "Applied Energistics 2", "AlgorithmX2", "A mod about storage, automation and wireless networks of digital items.", 41_900_000, ["Storage", "Technology"]],
  [237701, "Waystones", "BlayTheNinth", "Teleport back to activated waystones. Craft them or find them in villages.", 38_000_000, ["Adventure", "Utility"]],
  [416089, "Lithium", "jellysquid3", "A general-purpose optimization mod that improves game logic with no changes to behaviour.", 47_300_000, ["Performance", "Server"]],
  [394468, "Embeddium", "embeddedt", "A Forge and NeoForge port of the Sodium renderer with a focus on compatibility.", 21_600_000, ["Performance", "Client"]],
  [433760, "Tinkers' Construct", "mDiyo", "Build your own tools from the ground up, with modifiers, materials and smeltery crafting.", 33_400_000, ["Tools", "Technology"]],
  [349239, "Biomes O' Plenty", "Forstride", "Adds dozens of new biomes, plants, blocks and trees to explore across every dimension.", 28_800_000, ["World Gen"]],
  [282659, "Mekanism", "aidancbrady", "Ore processing, power generation, machines and jetpacks for the technician.", 26_200_000, ["Technology", "Energy"]],
  [297344, "Curios API", "TheIllusiveC4", "A flexible slot system for accessories such as rings, charms and necklaces.", 31_100_000, ["API and Library"]],
  [419699, "Architectury API", "shedaniel", "A intermediary api aimed to ease developing multiloader mods.", 27_700_000, ["API and Library"]],
  [558905, "Distant Horizons", "James_Seibel", "Render far beyond your normal view distance with level of detail terrain.", 19_400_000, ["Performance", "World Gen"]],
  [365293, "Ultra Mega Extended Tooling Pack", "ThirtyTwoCharAuthorNameForUi01", "A deliberately long project name that exercises ellipsis in cards, dialogs and installed lists.", 1_240_500, ["Tools", "Utility"]],
  [9001, "Locked Cosmetics", "ClosedDoorStudio", "Capes and hats. The author does not allow third-party launchers to download it.", 8_450_000, ["Cosmetic"]],
  [9002, "Flaky Library", "someone", "Always fails to download in the mock, to review failed file reporting.", 912_000, ["API and Library"]],
  [9003, "Orphan Addon", "someone", "Needs a dependency that cannot be resolved, to review unresolved dependency reporting.", 640_000, ["Utility"]],
  [9004, "Legacy Only Backport", "oldschool", "Has no file for any current Minecraft version, to review the no compatible file error.", 220_900, ["Utility"]],
  [229138, "Ender Storage", "ChickenBones", "Wireless storage chests and tanks linked by color combinations.", 12_900_000, ["Storage"]],
  [286382, "Storage Drawers", "jaquadro", "Compact item storage with drawers that hold stacks of one item type.", 22_400_000, ["Storage"]],
  [354778, "Supplementaries", "MehVahdJukaar", "Adds a wide variety of vanilla-style decorations and utility blocks.", 24_100_000, ["Decoration", "Utility"]],
  [447183, "Ars Nouveau", "baileyholl", "A spellcrafting mod: glyphs, familiars and ritual magic.", 18_200_000, ["Magic"]],
  [270789, "Quark", "Vazkii", "Small vanilla-style tweaks and additions across the whole game.", 55_300_000, ["Adventure", "Utility"]],
  [305254, "Ftb Quests", "LatvianModder", "Quest book system with teams, rewards and dependencies.", 15_600_000, ["Quests"]],
];

const PACKS: Seed[] = [
  [715572, "All the Mods 10", "ATMTeam", "Kitchen-sink modpack with more than 450 mods for NeoForge 1.21.1.", 42_100_000, ["Kitchen Sink"]],
  [452013, "Better Minecraft [NEOFORGE]", "Dark_Rune", "Vanilla-plus adventure pack with new dimensions, bosses and polished performance.", 28_900_000, ["Adventure and RPG"]],
  [524249, "Prominence II RPG", "Prominence", "A hybrid RPG with a hand-crafted overworld, classes and a long quest line.", 18_700_000, ["Adventure and RPG"]],
  [393160, "Create: Above and Beyond", "Dark_Rune", "Space-age Create progression with questing and custom machines.", 14_300_000, ["Tech", "Quests"]],
  [361392, "RLCraft", "Shivaxi", "A brutally hard survival pack: thirst, temperature, dragons and dismemberment.", 79_200_000, ["Hardcore", "Combat"]],
  [925200, "Fabulously Optimized", "Fabulously", "Performance and visual improvements for Fabric, with sane defaults.", 31_800_000, ["Performance"]],
  [400700, "Vault Hunters", "iGoodie", "Roguelite vault runs with classes, loot and a deep progression tree.", 17_900_000, ["Adventure and RPG"]],
  [681210, "SkyFactory 5", "Darkosto", "Start on a single tree in the void and automate your way out.", 12_500_000, ["Skyblock"]],
  [8001, "Blocked Pack Example", "someone", "Contains three files whose authors block third-party downloads.", 3_200_000, ["Kitchen Sink"]],
  [8002, "Closed Distribution Pack", "ClosedDoorStudio", "Cannot be installed by third-party launchers; use the CurseForge page.", 4_110_000, ["Adventure and RPG"]],
  [8003, "Empty Pack Shell", "someone", "Has no published files, to review the no files error.", 90_100, ["Small / Light"]],
  [333800, "The Extremely Long Modpack Name!", "ThirtyTwoCharAuthorNameForUi01", "A deliberately long modpack name that exercises ellipsis in cards and dialogs.", 640_000, ["Small / Light"]],
  [610099, "Cottage Witch Cozy", "pixelhearth", "A cozy farming and decoration pack with relaxed progression.", 5_400_000, ["Magic", "Exploration"]],
  [902144, "Chronicles of the Deep", "tidewalker", "An ocean-focused survival pack with new biomes and structures.", 2_900_000, ["Exploration"]],
];

const RESOURCES: Seed[] = [
  [394468001, "Faithful 32x", "Faithful Team", "A higher resolution take on the vanilla look that keeps every block recognisable.", 44_300_000, ["Faithful"]],
  [394468002, "Bare Bones", "Mojang Dev", "A simple, flat look that stays out of the way and keeps the frame rate high.", 21_700_000, ["16x", "Vanilla-like"]],
  [394468003, "Fresh Animations", "FreshLX", "Adds smooth animations to every mob in the game.", 18_900_000, ["Animated"]],
  [394468004, "Stay True", "Stay True Team", "Vanilla, only better: subtle detail without changing the style.", 9_600_000, ["Vanilla-like", "16x"]],
  [394468005, "Soartex Fanver", "SoarTex", "Smooth, painterly textures with a warm palette.", 4_100_000, ["Painterly"]],
];

const SHADERS: Seed[] = [
  [394469001, "Complementary Reimagined", "EminGT", "A shader that keeps the vanilla feel while adding realistic lighting, water and clouds.", 65_200_000, ["Fantasy", "Medium"]],
  [394469002, "BSL Shaders", "capttatsu", "Colourful, cinematic lighting with volumetric clouds and reflections.", 48_800_000, ["Cinematic", "High"]],
  [394469003, "Rethinking Voxels", "gri573", "Path-traced global illumination in a shader pack.", 6_700_000, ["Realistic", "Ultra"]],
  [394469004, "Photon", "sixthsurge", "Realistic shader with a focus on atmosphere and soft shadows.", 7_300_000, ["Realistic", "High"]],
];

type PlainClass = 12 | 6552;
function toProject(s: Seed, classId: 6 | 4471 | PlainClass): CfProject {
  const [id, name, author, summary, downloadCount, categories] = s;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return {
    id, name, slug, summary, author, downloadCount, categories, classId,
    // A few entries have no art, and one points at a dead URL: both must fall back to a tile.
    logoUrl: id === 361402 ? null : id === 32274 ? "https://media.forgecdn.net/avatars/missing-logo.png" : logo(id),
    websiteUrl: `https://www.curseforge.com/minecraft/${classId === 6 ? "mc-mods" : classId === 12 ? "texture-packs" : classId === 6552 ? "shaders" : "modpacks"}/${slug}`,
    allowModDistribution: id === 9001 ? false : null,
  };
}

const ALL_MODS = MODS.map((s) => toProject(s, 6));
const ALL_PACKS = PACKS.map((s) => toProject(s, 4471));
const ALL_RESOURCES = RESOURCES.map((s) => toProject(s, 12));
const ALL_SHADERS = SHADERS.map((s) => toProject(s, 6552));
const CATALOG = { mods: ALL_MODS, modpacks: ALL_PACKS, resourcepacks: ALL_RESOURCES, shaders: ALL_SHADERS } as const;
const byId = (id: number): CfProject | undefined => [...ALL_MODS, ...ALL_PACKS, ...ALL_RESOURCES, ...ALL_SHADERS].find((p) => p.id === id);

const VERSIONS = ["1.21.1", "1.20.1", "1.19.2", "1.16.5"];
const LOADERS: Array<Exclude<Loader, "vanilla">> = ["neoforge", "fabric", "forge"];

function buildFiles(p: CfProject): CfFile[] {
  if (p.id === 8003) return [];
  if (p.id === 9004) return [];
  const files: CfFile[] = [];
  let n = 0;
  const packs = p.classId === 4471;
  // Resource packs and shaders are plain zips with no loader.
  const plain = p.classId === 12 || p.classId === 6552;
  const zip = packs || plain;
  for (const v of VERSIONS) {
    for (const l of zip ? (["neoforge"] as const) : LOADERS) {
      if (!zip && v === "1.16.5" && l !== "forge") continue;
      if (!packs && v === "1.21.1" && l === "forge") continue;
      const tag = LOADER_TAG[l];
      const ver = `${1 + (n % 3)}.${(p.id % 9) + 2}.${n}`;
      const mk = (release: CfFile["releaseType"], suffix: string, k: number): CfFile => ({
        id: p.id * 100 + n * 10 + k,
        projectId: p.id,
        displayName: zip ? `${p.name} ${ver}${suffix}` : `${p.slug}-${v}-${ver}${suffix}`,
        fileName: `${p.slug}-${ver}${suffix}.${zip ? "zip" : "jar"}`,
        releaseType: release,
        gameVersions: plain ? [v] : [tag, v],
        downloadable: p.allowModDistribution !== false,
        date: new Date(Date.UTC(2026, 10 - (n % 9), 24 - (n % 20))).toISOString(),
        dependencies: [],
        fileLength: (4 + ((p.id + n) % 40)) * 1_048_576 + 313_000,
      });
      files.push(mk("release", "", 0));
      if (v === VERSIONS[0] && l === "neoforge") {
        files.push(mk("beta", "-beta.2", 1));
        files.push(mk("alpha", "-alpha.5", 2));
      }
      n++;
    }
  }
  return files;
}

export function createMockCf(deps: MockDeps) {
  // The real launcher always has the catalog ready (the Litoral service); "none" only simulates an outage.
  let keyState: "none" | "saved" | "env" = (() => {
    try {
      const v = window.sessionStorage.getItem("mockCfKey");
      return v === "none" || v === "env" ? v : "saved";
    } catch {
      return "saved";
    }
  })();
  const installed: Record<string, InstalledMod[]> = {
    atm10: [
      { projectId: 238222, fileId: 2382220, fileName: "jei-1.21.1-neoforge-19.21.0.jar", projectName: "Just Enough Items (JEI)", autoDependency: false, folder: "mods" },
      { projectId: 250398, fileId: 2503980, fileName: "create-1.21.1-6.0.4.jar", projectName: "Create", autoDependency: false, folder: "mods" },
      { projectId: 419699, fileId: 4196990, fileName: "architectury-13.0.8-neoforge.jar", projectName: "Architectury API", autoDependency: true, folder: "mods" },
      { projectId: 365293, fileId: 3652930, fileName: "ultra-mega-extended-tooling-pack-2.4.1.jar", projectName: "Ultra Mega Extended Tooling Pack", autoDependency: false, folder: "mods" },
      { projectId: 354778, fileId: 3547780, fileName: "supplementaries-1.21-3.1.18.jar", projectName: "Supplementaries", autoDependency: false, folder: "mods" },
    ],
    bmc5: [{ projectId: 361402, fileId: 3614020, fileName: "sodium-neoforge-0.6.0.jar", projectName: "Sodium", autoDependency: false, folder: "mods" }],
  };
  const blocked: Record<string, BlockedFile[]> = {};

  const keyCheck = () => {
    if (keyState === "none") throw new Error("curseforge_key_missing: no API key configured");
  };

  const instanceFor = (id: string): Instance => {
    const inst = deps.getInstances().find((i) => i.id === id);
    if (!inst) throw new Error(`Instance ${id} not found`);
    return inst;
  };
  const bump = (id: string, by: number) =>
    deps.setInstances(deps.getInstances().map((i) => (i.id === id ? { ...i, modCount: Math.max(0, i.modCount + by) } : i)));
  const guardGame = (id: string) => {
    if (deps.isRunning(id)) throw new Error("Stop the game before changing its mods");
  };

  const progress = (stage: InstallProgress["stage"], p: number, message: string, instanceId: string | null) =>
    deps.emit("install-progress", { instanceId, stage, progress: p, message });

  const blockedFor = (p: CfProject, folder = "mods"): BlockedFile => ({
    projectId: p.id,
    fileId: p.id * 100,
    name: p.name,
    fileName: `${p.slug}-1.0.jar`,
    websiteUrl: p.websiteUrl,
    folder,
  });

  const packInstance = async (name: string, mc: string, loader: Loader, id: string, total: number, blockedList: BlockedFile[]) => {
    deps.beginInstall();
    progress("pack", 0.02, "Downloading modpack", null);
    await deps.step(500);
    progress("pack", 0.12, "Downloading modpack", null);
    await deps.step(350);
    const unique = `${id}-${Math.random().toString(36).slice(2, 6)}`;
    const inst: Instance = {
      id: unique, name, fullName: name, mcVersion: mc, loader, loaderVersion: null,
      modCount: total - blockedList.length, playtimeMin: 0, lastPlayedAt: null, ramMb: 8192,
      scene: loader === "fabric" || loader === "quilt" ? "castle" : loader === "forge" ? "gear" : "atm",
    };
    deps.setInstances([...deps.getInstances(), inst]);
    progress("instance", 0.16, "Creating the instance", unique);
    // Cancelling removes the half-made instance, as the backend does.
    const drop = (e: unknown): never => {
      deps.setInstances(deps.getInstances().filter((i) => i.id !== unique));
      throw e;
    };
    await deps.step(300).catch(drop);
    for (let n = 1; n <= 12; n++) {
      const done = Math.round((total * n) / 12);
      progress("mods", 0.16 + 0.7 * (n / 12), `Mods ${done}/${total}`, unique);
      await deps.step(220).catch(drop);
    }
    progress("overrides", 0.92, "Applying pack files", unique);
    await deps.step(500).catch(drop);
    progress("done", 1, "Done", unique);
    if (blockedList.length) blocked[unique] = blockedList;
    installed[unique] = [];
    return inst;
  };

  return {
    keyStatus: async (): Promise<boolean> => keyState !== "none",
    setKey: async (key: string): Promise<void> => {
      await deps.delay(650);
      deps.devFail("cf_set_key");
      const k = key.trim();
      if (!k || k.length > 200) throw new Error("curseforge_key_invalid: the key is empty or too long");
      if (k.length < 20 || k.toLowerCase().startsWith("bad")) throw new Error("curseforge_key_invalid: CurseForge rejected the key (HTTP 403)");
      keyState = "saved";
      try {
        window.sessionStorage.setItem("mockCfKey", "saved");
      } catch {
        /* ignore */
      }
    },
    search: async (p: CfSearchParams): Promise<CfSearchResult> => {
      await deps.delay(p.page ? 450 : 520);
      deps.devFail("cf_search");
      keyCheck();
      const q = p.query.trim().toLowerCase();
      let list = CATALOG[p.kind].filter(
        (x) => !q || x.name.toLowerCase().includes(q) || x.summary.toLowerCase().includes(q) || x.author.toLowerCase().includes(q),
      );
      if (p.sort === "name") list = [...list].sort((a, b) => a.name.localeCompare(b.name));
      else if (p.sort === "updated") list = [...list].reverse();
      else list = [...list].sort((a, b) => b.downloadCount - a.downloadCount);
      const page = p.page ?? 0;
      return { projects: list.slice(page * MOCK_PAGE_SIZE, (page + 1) * MOCK_PAGE_SIZE), total: list.length };
    },
    listFiles: async (projectId: number, mcVersion?: string, loader?: Loader): Promise<CfFile[]> => {
      await deps.delay(380);
      deps.devFail("cf_list_files");
      keyCheck();
      const p = byId(projectId);
      if (!p) throw new Error("curseforge_http_404: project not found");
      let files = buildFiles(p);
      if (mcVersion) files = files.filter((f) => f.gameVersions.includes(mcVersion));
      if (loader && loader !== "vanilla" && p.classId === 6) files = files.filter((f) => f.gameVersions.includes(LOADER_TAG[loader]));
      return files.slice(0, 10);
    },
    installMod: async (instanceId: string, projectId: number, fileId?: number): Promise<ModInstallResult> => {
      deps.devFail("cf_install_mod");
      guardGame(instanceId);
      keyCheck();
      const inst = instanceFor(instanceId);
      const p = byId(projectId);
      if (!p) throw new Error("curseforge_http_404: project not found");
      const plain = p.classId === 12 || p.classId === 6552;
      const folder = p.classId === 12 ? "resourcepacks" : p.classId === 6552 ? "shaderpacks" : "mods";
      if (!plain && inst.loader === "vanilla") throw new Error("curseforge_vanilla_instance: this instance has no mod loader");
      const files = buildFiles(p).filter((f) => f.gameVersions.includes(inst.mcVersion) && (plain || f.gameVersions.includes(LOADER_TAG[inst.loader as Exclude<Loader, "vanilla">])));
      const file = files.find((f) => f.id === fileId) ?? files[0];
      deps.beginInstall();
      progress("mods", 0.1, "Resolving mod files", instanceId);
      await deps.step(450);
      if (!file) throw new Error("curseforge_no_compatible_file: no file matches this Minecraft version and loader");
      if (p.id === 9001) {
        progress("done", 1, "Done", instanceId);
        const b = { ...blockedFor(p), fileId: file.id, fileName: file.fileName };
        blocked[instanceId] = [...(blocked[instanceId] ?? []), b];
        return { installed: [], blockedFiles: [b], failedFiles: [], unresolvedDependencies: [] };
      }
      progress("mods", 0.45, "Downloading mods", instanceId);
      await deps.step(600);
      if (p.id === 9002) {
        progress("done", 1, "Done", instanceId);
        return { installed: [], blockedFiles: [], failedFiles: [{ projectId: p.id, fileId: file.id, name: p.name, reason: "Checksum mismatch after download" }], unresolvedDependencies: [] };
      }
      const main: InstalledMod = { projectId: p.id, fileId: file.id, fileName: file.fileName, projectName: p.name, autoDependency: false, folder };
      const deps2: InstalledMod[] = !plain && p.id % 2 === 0
        ? [{ projectId: 419699, fileId: 4196990, fileName: "architectury-13.0.8.jar", projectName: "Architectury API", autoDependency: true, folder: "mods" }]
        : [];
      const list = installed[instanceId] ?? [];
      const fresh = [main, ...deps2].filter((m) => !list.some((x) => x.projectId === m.projectId));
      installed[instanceId] = [...list, ...fresh];
      bump(instanceId, fresh.length);
      progress("done", 1, "Done", instanceId);
      return {
        installed: [main, ...deps2],
        blockedFiles: [],
        failedFiles: [],
        unresolvedDependencies: p.id === 9003 ? [4242] : [],
      };
    },
    removeMod: async (instanceId: string, projectId: number): Promise<void> => {
      await deps.delay(350);
      deps.devFail("cf_remove_mod");
      guardGame(instanceId);
      instanceFor(instanceId);
      installed[instanceId] = (installed[instanceId] ?? []).filter((m) => m.projectId !== projectId);
      bump(instanceId, -1);
    },
    listInstalled: async (instanceId: string): Promise<InstalledMod[]> => {
      await deps.delay(380);
      deps.devFail("cf_list_installed_mods");
      const inst = instanceFor(instanceId);
      if (inst.loader === "vanilla") throw new Error("curseforge_vanilla_instance: this instance has no mod loader");
      return structuredClone(installed[instanceId] ?? []);
    },
    installModpack: async (projectId: number, fileId?: number, name?: string): Promise<ModpackInstallResult> => {
      deps.devFail("cf_install_modpack");
      keyCheck();
      const p = byId(projectId);
      if (!p) throw new Error("curseforge_http_404: project not found");
      if (p.id === 8002) throw new Error("curseforge_pack_blocked: the author does not allow third-party launchers to install this pack");
      if (p.id === 8003) throw new Error("curseforge_no_files: this project has no files");
      const file = buildFiles(p).find((f) => f.id === fileId) ?? buildFiles(p)[0];
      const total = 58;
      const bl = p.id === 8001 ? [blockedFor(p), { ...blockedFor(p), fileId: 800_200, name: "Shader Bundle Pro", fileName: "shader-bundle-pro-2.1.jar" }, { ...blockedFor(p), fileId: 800_300, name: "Ultra Mega Extended Tooling Pack", fileName: "ultra-mega-extended-tooling-pack-2.4.1.jar", folder: "resourcepacks" }] : [];
      const inst = await packInstance(name?.trim() || p.name.slice(0, 32), "1.21.1", "neoforge", p.slug, total, bl);
      return {
        instance: inst, packName: p.name, packVersion: file?.displayName.replace(p.name, "").trim() || "1.0.0",
        installed: total - bl.length, total, blockedFiles: bl, failedFiles: p.id === 8001 ? [{ projectId: 777, fileId: 7770, name: "Broken Shader Loader", reason: "HTTP 500 from CDN" }] : [],
      };
    },
    importManual: async (instanceId: string, dir: string): Promise<ManualImportResult> => {
      await deps.delay(700);
      deps.devFail("cf_import_manual_files");
      instanceFor(instanceId);
      // An empty folder means Downloads, where the preview never has the files.
      if (!dir.trim()) return { imported: [], remaining: blocked[instanceId] ?? [] };
      const pending = blocked[instanceId] ?? [];
      // First pass imports all but the last file, to review the "remaining" state.
      const take = dir.toLowerCase().includes("all") || pending.length <= 1 ? pending.length : pending.length - 1;
      const done = pending.slice(0, take);
      const rest = pending.slice(take);
      blocked[instanceId] = rest;
      const imported: InstalledMod[] = done.map((b) => ({ projectId: b.projectId, fileId: b.fileId, fileName: b.fileName, projectName: b.name, autoDependency: false, folder: b.folder }));
      installed[instanceId] = [...(installed[instanceId] ?? []), ...imported];
      bump(instanceId, imported.filter((m) => m.folder === "mods").length);
      return { imported, remaining: rest };
    },
    importMrpack: async (path: string, name?: string): Promise<ModpackInstallResult> => {
      deps.devFail("import_mrpack");
      if (!path.trim().toLowerCase().endsWith(".mrpack")) throw new Error("Pick a .mrpack file");
      if (/broken/i.test(path)) throw new Error("This .mrpack is not valid: modrinth.index.json is missing");
      const base = path.split(/[\\/]/).pop()!.replace(/\.mrpack$/i, "");
      const total = 31;
      const inst = await packInstance(name?.trim() || base.slice(0, 32), "1.20.1", "fabric", "mrpack", total, []);
      return { instance: inst, packName: base, packVersion: "1.4.2", installed: total, total, blockedFiles: [], failedFiles: [] };
    },
    /** Blocked files that remain pending for an instance (mock-side truth). */
    pendingFor: (id: string): BlockedFile[] => blocked[id] ?? [],
  };
}
