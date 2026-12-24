/**
 * The last answers of the account server, so screens paint at once and refresh behind.
 * Communities and the own skin also go to disk; chat messages stay in memory only.
 * Everything belongs to one account: another owner starts empty.
 */
import type { ChatMessage, ChatReaction, CommunityDetail, CommunityInvite, CommunitySummary } from "./types";

export type CacheStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface CachedConversation {
  messages: ChatMessage[];
  reactions: ChatReaction[];
  files: boolean;
}

interface Disk {
  owner: string;
  communities: CommunitySummary[] | null;
  invites: CommunityInvite[];
  /** Most recently used last. */
  details: CommunityDetail[];
  skin: string | null;
}

const KEY = "litoral.cache";
const MAX_DETAILS = 5;
const MAX_CONVERSATIONS = 8;
const MAX_MESSAGES = 100;

const empty = (owner: string): Disk => ({ owner, communities: null, invites: [], details: [], skin: null });

function read(store: CacheStore | null): Disk {
  try {
    const v: unknown = JSON.parse(store?.getItem(KEY) ?? "null");
    if (v && typeof v === "object") {
      const d = v as Partial<Disk>;
      if (typeof d.owner === "string" && Array.isArray(d.details) && Array.isArray(d.invites)) return { ...empty(d.owner), ...d };
    }
  } catch {
    // A broken or unreadable value only means loading from the server.
  }
  return empty("");
}

export function createCache(store: CacheStore | null) {
  let disk = read(store);
  let written = "";
  const conversations = new Map<string, CachedConversation>();

  const save = () => {
    if (!disk.owner) return;
    // Who was in a voice channel is only true at the moment it was asked.
    const text = JSON.stringify({ ...disk, details: disk.details.map((d) => ({ ...d, voice: d.voice?.map((v) => ({ ...v, members: [], seconds: null, since: undefined })) })) });
    if (text === written) return;
    try {
      store?.setItem(KEY, text);
      written = text;
    } catch {
      // Full or blocked storage: the memory copy still works.
    }
  };
  const dropDetail = (id: number) => {
    disk.details = disk.details.filter((d) => d.id !== id);
  };

  return {
    /** `null` signs out: nothing of the account is kept. */
    setOwner(owner: string | null): void {
      if (owner === disk.owner) return;
      disk = empty(owner ?? "");
      written = "";
      conversations.clear();
      try {
        store?.removeItem(KEY);
      } catch {
        // Nothing to clean where nothing can be written.
      }
    },
    communities: () => disk.communities,
    invites: () => disk.invites,
    putInbox(communities: CommunitySummary[], invites: CommunityInvite[]): void {
      disk.communities = communities;
      disk.invites = invites;
      // Deleted, left or expelled: nothing of that community stays on disk.
      disk.details = disk.details.filter((d) => communities.some((c) => c.id === d.id));
      save();
    },
    detail: (id: number): CommunityDetail | null => disk.details.find((d) => d.id === id) ?? null,
    putDetail(detail: CommunityDetail): void {
      dropDetail(detail.id);
      disk.details = [...disk.details, detail].slice(-MAX_DETAILS);
      save();
    },
    dropDetail(id: number): void {
      dropDetail(id);
      save();
    },
    skin: () => disk.skin,
    putSkin(skin: string | null): void {
      disk.skin = skin;
      save();
    },
    conversation: (key: string): CachedConversation | null => conversations.get(key) ?? null,
    putConversation(key: string, value: CachedConversation): void {
      conversations.delete(key);
      conversations.set(key, { ...value, messages: value.messages.slice(-MAX_MESSAGES) });
      const oldest = conversations.keys().next().value;
      if (conversations.size > MAX_CONVERSATIONS && oldest !== undefined) conversations.delete(oldest);
    },
  };
}

export const cache = createCache(typeof window === "undefined" ? null : window.localStorage);
