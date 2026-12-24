/**
 * Browser preview of shared servers. The chat with Alex_Lit holds an invitation; once a server is
 * shared, `sessionStorage.mockShared` = `locked`, `conflict`, `jars` or `full` shows each failure.
 */
import type { ServerInfo, SharedChoice, SharedJoined, SharedList, SharedPreview, SharedTransfer } from "./types";

const MB = 1_048_576;
const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));
const done: SharedTransfer = { version: 1, downloaded: false, bytes: 149 * MB, files: 152, manualMods: [], withheld: [] };

const mode = () => window.sessionStorage.getItem("mockShared");
const failIfFull = () => {
  if (mode() === "full") throw new Error("storage_full: There is no room in the shared space right now.");
};

export function createMockShared(servers: () => ServerInfo[]) {
  const list: SharedList = { items: [], usage: { stored: 0, downloaded: 0, downloadLimit: 3072 * MB, worldLimit: 300 * MB } };
  const share = (id: string, username: string) => {
    const server = servers().find((s) => s.id === id);
    if (!server) throw new Error(`Server ${id} not found`);
    server.sharedId ??= `shared-${id}`;
    let item = list.items.find((i) => i.id === server.sharedId);
    if (!item) {
      item = { id: server.sharedId, name: server.name, owner: "Pedro_Lit", mine: true, mcVersion: "1.21.1", loader: "neoforge", version: 1, size: 149 * MB, runningBy: null, members: [{ username: "Pedro_Lit", me: true, state: "current" }] };
      list.items.push(item);
    }
    if (!item.members.some((m) => m.username === username)) item.members.push({ username, me: false, state: "waiting" });
  };
  return {
    list: async (): Promise<SharedList> => {
      const out = structuredClone(list);
      if (mode() === "locked") for (const item of out.items) item.runningBy = "Alex_Lit";
      return out;
    },
    /** What the desktop app refuses before a shared server starts. */
    beforeStart: (id: string): void => {
      if (!servers().find((s) => s.id === id)?.sharedId) return;
      if (mode() === "locked") throw new Error("locked: Alex_Lit has this server running right now.");
      if (mode() === "conflict") throw new Error("shared_conflict: a friend published a newer version");
      if (mode() === "jars") throw new Error("shared_new_jars: Alex_Lit: create-addon-1.0.jar");
    },
    preview: async (_id: string): Promise<SharedPreview> => {
      await wait(700);
      return { bytes: 149 * MB, limit: 300 * MB, files: 152, ownMods: ["litoral-extra-1.0.jar"], catalogMods: 214, withheld: ["config/discordintegration.toml"] };
    },
    share: async (id: string, username: string): Promise<SharedTransfer> => {
      await wait(900);
      failIfFull();
      share(id, username);
      return done;
    },
    sync: async (_id: string): Promise<SharedTransfer> => {
      await wait(900);
      failIfFull();
      return { ...done, downloaded: true, bytes: 12 * MB, files: 4 };
    },
    resolve: async (_id: string, _choice: SharedChoice): Promise<void> => {
      await wait(200);
      window.sessionStorage.removeItem("mockShared");
    },
    join: async (sharedId: string, acceptEula: boolean): Promise<SharedJoined> => {
      if (!acceptEula) throw new Error("eula_not_accepted: accept the Minecraft EULA to host a server");
      await wait(1200);
      failIfFull();
      let server = servers().find((s) => s.sharedId === sharedId);
      if (!server) {
        server = { id: "srv-shared", name: "Create de Alex", mcVersion: "1.21.1", ramMb: 6144, port: 25570, litoralOnly: true, maxPlayers: 20, status: "stopped", address: null, backupHours: 3, loader: "neoforge", skippedMods: [], sourceInstanceId: null, pendingMods: [], autoRestart: true, sharedId };
        servers().push(server);
        list.items.push({ id: sharedId, name: server.name, owner: "Alex_Lit", mine: false, mcVersion: "1.21.1", loader: "neoforge", version: 1, size: 149 * MB, runningBy: null, members: [{ username: "Alex_Lit", me: false, state: "current" }, { username: "Pedro_Lit", me: true, state: "current" }] });
      }
      return { serverId: server.id, received: { ...done, downloaded: true }, pending: null };
    },
    removeMember: async (sharedId: string, username: string): Promise<void> => {
      await wait(300);
      const item = list.items.find((i) => i.id === sharedId);
      if (item) item.members = item.members.filter((m) => m.username !== username);
    },
    stop: async (id: string): Promise<void> => {
      await wait(300);
      const server = servers().find((s) => s.id === id);
      list.items = list.items.filter((i) => i.id !== server?.sharedId);
      if (server) server.sharedId = null;
    },
  };
}
