/** Browser preview of shared servers. Names containing "full" show the no-room error. */
import type { SharedChoice, SharedJoined, SharedList, SharedPreview, SharedTransfer } from "./types";

const MB = 1_048_576;
const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));
const done: SharedTransfer = { version: 1, bytes: 149 * MB, files: 152, manualMods: [], withheld: [] };

export function createMockShared(servers: () => { id: string; name: string; sharedId?: string | null }[]) {
  const list: SharedList = { items: [], usage: { stored: 0, downloaded: 0, downloadLimit: 3072 * MB, worldLimit: 300 * MB } };
  const share = (id: string, username: string) => {
    const server = servers().find((s) => s.id === id);
    if (!server) throw new Error(`Server ${id} not found`);
    server.sharedId ??= `shared-${id}`;
    let item = list.items.find((i) => i.id === server.sharedId);
    if (!item) {
      item = { id: server.sharedId, name: server.name, owner: "you", mine: true, mcVersion: "1.21.1", loader: "neoforge", version: 1, size: 149 * MB, runningBy: null, members: [{ username: "you", me: true, state: "current" }] };
      list.items.push(item);
    }
    if (!item.members.some((m) => m.username === username)) item.members.push({ username, me: false, state: "waiting" });
  };
  return {
    list: async (): Promise<SharedList> => structuredClone(list),
    preview: async (_id: string): Promise<SharedPreview> => {
      await wait(700);
      return { bytes: 149 * MB, limit: 300 * MB, files: 152, ownMods: ["litoral-extra-1.0.jar"], catalogMods: 214, withheld: ["config/discordintegration.toml"] };
    },
    share: async (id: string, username: string): Promise<SharedTransfer> => {
      await wait(900);
      if (username.includes("full")) throw new Error("storage_full: There is no room in the shared space right now.");
      share(id, username);
      return done;
    },
    sync: async (_id: string): Promise<SharedTransfer> => {
      await wait(900);
      return done;
    },
    resolve: async (_id: string, _choice: SharedChoice): Promise<void> => wait(200),
    join: async (_sharedId: string, acceptEula: boolean): Promise<SharedJoined> => {
      if (!acceptEula) throw new Error("eula_not_accepted: accept the Minecraft EULA to host a server");
      await wait(1200);
      return { serverId: "srv-shared", received: done, pending: null };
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
