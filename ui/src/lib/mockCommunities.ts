/** Communities for the browser build (`npm run dev`), so the screen can be reviewed without the Rust side. */
import { channelSlug } from "./community";
import { mockAttach, mockChat, mockReaction, mockSend } from "./mockChat";
import type { ChannelPage, ChatMessage, ChatReaction, ChatUpload, CommunityAction, CommunityDetail, CommunityResult, Inbox } from "./types";

interface Group {
  id: number;
  name: string;
  owner: boolean;
  muted: boolean;
  invitedBy?: string;
  channels: Array<{ id: number; name: string; unread: number }>;
  members: CommunityDetail["members"];
  /** `started` is when the channel stopped being empty (ms), as the server keeps it. */
  voice?: Array<NonNullable<CommunityDetail["voice"]>[number] & { started?: number }>;
}

const member = (username: string, over: Partial<CommunityDetail["members"][number]> = {}) => ({ username, owner: false, me: false, invited: false, online: false, skin: null, ...over });
const me = () => (JSON.parse(window.sessionStorage.getItem("mockLitoral") ?? "null") as { name?: string } | null)?.name ?? "Steve";

let nextId = 100;
let groups: Group[] | null = null;
const messages: Array<ChatMessage & { channel: number }> = [];
const reactions: Array<ChatReaction & { channel: number }> = [];
const wait = (ms = 150) => new Promise<void>((r) => setTimeout(r, ms));
const fail = (code: string) => new Error(`${code}: ${code}`);

function push(channel: number, m: Omit<ChatMessage, "id" | "createdAt">, ago = 0): number {
  const id = ++nextId;
  messages.push({ ...m, id, createdAt: Date.now() / 1000 - ago, channel });
  return id;
}

function all(): Group[] {
  if (groups) return groups;
  groups = [
    {
      id: 1, name: "Los pibes del río", owner: true, muted: false,
      channels: [{ id: 11, name: "general", unread: 0 }, { id: 12, name: "coordenadas", unread: 2 }],
      voice: [{ id: 111, name: "general", started: Date.now() - 754_000, members: [{ username: "Alex_Lit", seconds: 754 }, { username: "Notch_fan", seconds: 62 }] }, { id: 112, name: "minería", members: [] }],
      members: [member(me(), { owner: true, me: true, online: true }), member("Alex_Lit", { online: true }), member("Notch_fan"), member("Creeper99", { invited: true })],
    },
    { id: 2, name: "SMP de los viernes", owner: false, muted: false, channels: [{ id: 21, name: "general", unread: 3 }], members: [member("Alex_Lit", { owner: true, online: true }), member(me(), { me: true, online: true })] },
    { id: 3, name: "Speedrunners", owner: false, muted: false, invitedBy: "Alex_Lit", channels: [{ id: 31, name: "general", unread: 0 }], members: [member("Alex_Lit", { owner: true, online: true })] },
  ];
  const first = push(11, { mine: false, from: "Alex_Lit", kind: "text", text: "¿Quién entra hoy? Arreglé el puente." }, 5000);
  push(11, { mine: false, from: "Notch_fan", kind: "text", text: "yo, después de cenar" }, 4800);
  push(11, { mine: true, from: me(), kind: "text", text: "Me sumo. Llevo comida para la mina.", replyTo: first }, 4700);
  push(12, { mine: false, from: "Alex_Lit", kind: "text", text: "Fortaleza: 1240 34 -880" }, 300);
  push(12, { mine: false, from: "Alex_Lit", kind: "text", text: "La granja de hierro quedó en -200 70 410" }, 280);
  reactions.push({ channel: 11, messageId: first, emoji: "🔥", mine: false });
  return groups;
}

const joined = () => all().filter((g) => !g.invitedBy);
/** Who is in a voice channel of the preview, for the fake voice server. */
export const mockVoiceRoom = (channelId: number) => joined().flatMap((g) => g.voice ?? []).find((v) => v.id === channelId) ?? null;
const ofVoice = (channelId: number) => {
  const g = joined().find((x) => x.voice?.some((v) => v.id === channelId));
  if (!g) throw fail("channel_gone");
  return g;
};

const byId = (id: number) => {
  const g = joined().find((x) => x.id === id);
  if (!g) throw fail("not_found");
  return g;
};
const ofChannel = (channelId: number) => {
  const g = joined().find((x) => x.channels.some((c) => c.id === channelId));
  if (!g) throw fail("channel_gone");
  return g;
};

function act(a: CommunityAction): CommunityResult {
  switch (a.kind) {
    case "create": {
      const id = ++nextId;
      const channelId = ++nextId;
      all().push({ id, name: a.name.trim(), owner: true, muted: false, channels: [{ id: channelId, name: "general", unread: 0 }], members: [member(me(), { owner: true, me: true, online: true })] });
      return { id, channelId };
    }
    case "rename": byId(a.id).name = a.name.trim(); break;
    case "delete": case "leave": groups = all().filter((g) => g.id !== a.id); break;
    case "invite": byId(a.id).members.push(member(a.username, { invited: true })); break;
    case "respond": {
      const g = all().find((x) => x.id === a.id);
      if (!g) throw fail("not_found");
      if (!a.accept) groups = all().filter((x) => x !== g);
      else {
        g.invitedBy = undefined;
        g.members.push(member(me(), { me: true, online: true }));
      }
      break;
    }
    case "kick": byId(a.id).members = byId(a.id).members.filter((m) => m.username !== a.username); break;
    case "mute": byId(a.id).muted = a.on; break;
    case "createChannel": {
      const g = byId(a.id);
      const name = channelSlug(a.name);
      if (g.channels.some((c) => c.name === name)) throw fail("name_taken");
      const id = ++nextId;
      g.channels.push({ id, name, unread: 0 });
      return { id };
    }
    case "renameChannel": {
      const c = ofChannel(a.channelId).channels.find((x) => x.id === a.channelId);
      if (c) c.name = channelSlug(a.name);
      break;
    }
    case "deleteChannel": {
      const g = ofChannel(a.channelId);
      g.channels = g.channels.filter((c) => c.id !== a.channelId);
      break;
    }
    case "send": ofChannel(a.channelId); return { id: push(a.channelId, { mine: true, from: me(), kind: "text", text: a.text, replyTo: a.replyTo, clientId: a.clientId }) };
    case "react": {
      const at = reactions.findIndex((r) => r.messageId === a.messageId && r.emoji === a.emoji && r.mine);
      if (a.on && at < 0) reactions.push({ channel: a.channelId, messageId: a.messageId, emoji: a.emoji, mine: true });
      if (!a.on && at >= 0) reactions.splice(at, 1);
      break;
    }
    case "typing": break;
    case "createVoice": {
      const g = byId(a.id);
      const name = channelSlug(a.name);
      if (g.voice?.some((c) => c.name === name)) throw fail("name_taken");
      const id = ++nextId;
      (g.voice ??= []).push({ id, name, members: [] });
      return { id };
    }
    case "renameVoice": {
      const c = mockVoiceRoom(a.channelId);
      if (c) c.name = channelSlug(a.name);
      break;
    }
    case "deleteVoice": {
      const g = ofVoice(a.channelId);
      g.voice = g.voice?.filter((c) => c.id !== a.channelId);
      break;
    }
  }
  return {};
}

export const mockCommunities = {
  chatInbox: async (): Promise<Inbox> => {
    if (!window.sessionStorage.getItem("mockLitoral")) return { unread: [], communities: [], invites: [] };
    return {
      unread: await mockChat.chatUnread(),
      communities: joined().map((g) => ({ id: g.id, name: g.name, owner: g.owner, muted: g.muted, unread: g.channels.reduce((n, c) => n + c.unread, 0), lastId: 1 })),
      invites: all().filter((g) => g.invitedBy).map((g) => ({ id: g.id, name: g.name, from: g.invitedBy ?? "" })),
    };
  },
  communityDetail: async (id: number): Promise<CommunityDetail> => {
    await wait();
    const g = byId(id);
    return { id, name: g.name, owner: g.owner, muted: g.muted, channels: g.channels.map((c) => ({ ...c })), voice: (g.voice ?? []).map(({ started, ...v }) => ({ ...v, seconds: v.members.length && started ? Math.round((Date.now() - started) / 1000) : null, members: [...v.members] })), members: g.members.map((m) => ({ ...m })) };
  },
  communityMessages: async (channelId: number, after: number): Promise<ChannelPage> => {
    await wait();
    const channel = ofChannel(channelId).channels.find((c) => c.id === channelId);
    if (channel) channel.unread = 0;
    return {
      messages: messages.filter((m) => m.channel === channelId && m.id > after).map(({ channel: _c, ...m }) => m),
      reactions: reactions.filter((r) => r.channel === channelId).map(({ channel: _c, ...r }) => r),
      typing: [],
      files: true,
    };
  },
  communityAction: async (action: CommunityAction): Promise<CommunityResult> => {
    if (action.kind === "send") await mockSend(action.text, action.clientId);
    else if (action.kind === "react") await mockReaction();
    else await wait();
    return act(action);
  },
  chatUpload: async (file: ChatUpload, bytes: Uint8Array, onProgress: (sent: number, total: number) => void): Promise<number> => {
    if (file.channel == null) return mockChat.chatUpload(file, bytes, onProgress);
    const attachment = await mockAttach(file, bytes, onProgress);
    return push(file.channel, { mine: true, from: me(), kind: "file", caption: file.caption, text: file.caption, replyTo: file.replyTo, clientId: file.clientId, attachment });
  },
};
