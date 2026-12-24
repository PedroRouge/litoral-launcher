/**
 * What the player sent and the server has not shown back yet (tested with `npm test`). It lives outside the
 * screens, so switching conversations or leaving the chat loses nothing.
 */
import type { ChatMessage, ChatReaction } from "./types";

export interface OutFile {
  name: string;
  mime: string;
  bytes: Uint8Array;
  durationMs: number | null;
}

export interface OutMessage {
  /** Made here; the server echoes it back, which is how the two are matched. */
  clientId: string;
  /** Stand-in for the server id until there is one: negative, so it never clashes. */
  tempId: number;
  conversation: string;
  text: string;
  replyTo: number | null;
  file: OutFile | null;
  createdAt: number;
  status: "sending" | "sent" | "failed";
  error: unknown;
  serverId: number | null;
  /** Bytes of the file already handed to the connection. */
  progress: number;
}

export interface ReactionOp {
  opId: number;
  conversation: string;
  messageId: number;
  emoji: string;
  on: boolean;
  status: "sending" | "done" | "failed";
  error: unknown;
  doneAt: number;
}

export interface Attempt {
  /** True from the second try on: the server then looks for what the first one may have saved. */
  retry: boolean;
  onProgress: (sent: number) => void;
}

/** Sends one message and answers the server id (0 when the server says none). */
export type Deliver = (message: OutMessage, attempt: Attempt) => Promise<number>;

export interface Snapshot {
  messages: OutMessage[];
  reactions: ReactionOp[];
}

export interface NewMessage {
  text: string;
  replyTo: number | null;
  file: OutFile | null;
}

/** Retrying cannot help with these: the player no longer has access. */
const FINAL = /^(not_friends|channel_gone)\b/;
/** The app's errors carry a `code`; a raw one says it before the colon. */
export const isFinalError = (e: unknown): boolean =>
  FINAL.test((e as { code?: string | null } | null)?.code ?? (e instanceof Error ? e.message : String(e)));

export function createOutbox(clock: () => number = () => performance.now()) {
  let state: Snapshot = { messages: [], reactions: [] };
  let lastId = 0;
  const listeners = new Set<() => void>();
  const chains = new Map<string, Promise<void>>();
  const delivers = new Map<string, Deliver>();
  const reactors = new Map<number, () => Promise<unknown>>();

  const set = (next: Partial<Snapshot>) => {
    state = { ...state, ...next };
    listeners.forEach((l) => l());
  };
  /** One at a time per key, so the server keeps the order the player used. */
  const inLine = (key: string, job: () => Promise<void>) => {
    chains.set(key, (chains.get(key) ?? Promise.resolve()).then(job));
  };
  const find = (clientId: string) => state.messages.find((m) => m.clientId === clientId);
  const patch = (clientId: string, p: Partial<OutMessage>) => set({ messages: state.messages.map((m) => (m.clientId === clientId ? { ...m, ...p } : m)) });
  const patchOp = (opId: number, p: Partial<ReactionOp>) => set({ reactions: state.reactions.map((r) => (r.opId === opId ? { ...r, ...p } : r)) });

  const send = (clientId: string, conversation: string, retry: boolean) =>
    inLine(conversation, async () => {
      const message = find(clientId);
      const deliver = delivers.get(clientId);
      if (!message || !deliver || message.status !== "sending") return;
      try {
        const serverId = await deliver(message, { retry, onProgress: (progress) => patch(clientId, { progress }) });
        patch(clientId, { status: "sent", serverId: serverId || null });
      } catch (error) {
        patch(clientId, { status: "failed", error });
      }
    });

  const runReaction = (op: ReactionOp) =>
    inLine(`${op.conversation} ${op.messageId} ${op.emoji}`, async () => {
      const react = reactors.get(op.opId);
      if (!react) return;
      try {
        await react();
        patchOp(op.opId, { status: "done", doneAt: clock() });
      } catch (error) {
        patchOp(op.opId, { status: "failed", error });
      }
    });

  const dropReaction = (opId: number) => {
    reactors.delete(opId);
    set({ reactions: state.reactions.filter((r) => r.opId !== opId) });
  };

  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    post(conversation: string, message: NewMessage, deliver: Deliver): string {
      const clientId = crypto.randomUUID();
      delivers.set(clientId, deliver);
      set({ messages: [...state.messages, { ...message, clientId, conversation, tempId: -++lastId, createdAt: Date.now() / 1000, status: "sending", error: null, serverId: null, progress: 0 }] });
      send(clientId, conversation, false);
      return clientId;
    },
    retry(clientId: string): void {
      const message = find(clientId);
      if (message?.status !== "failed") return;
      // It goes to the end, which is where the server will put it.
      set({ messages: [...state.messages.filter((m) => m !== message), { ...message, status: "sending", error: null, progress: 0, createdAt: Date.now() / 1000 }] });
      send(clientId, message.conversation, true);
    },
    discard(clientId: string): void {
      delivers.delete(clientId);
      set({ messages: state.messages.filter((m) => m.clientId !== clientId) });
    },
    /** Forgets what the server already shows. */
    settle(conversation: string, server: ChatMessage[]): void {
      const gone = state.messages.filter((m) => m.conversation === conversation && isShown(m, server));
      if (!gone.length) return;
      gone.forEach((m) => delivers.delete(m.clientId));
      set({ messages: state.messages.filter((m) => !gone.includes(m)) });
    },
    react(conversation: string, messageId: number, emoji: string, on: boolean, react: () => Promise<unknown>): void {
      const same = (r: ReactionOp) => r.conversation === conversation && r.messageId === messageId && r.emoji === emoji;
      state.reactions.filter(same).forEach((r) => r.status !== "sending" && reactors.delete(r.opId));
      const op: ReactionOp = { opId: ++lastId, conversation, messageId, emoji, on, status: "sending", error: null, doneAt: 0 };
      reactors.set(op.opId, react);
      set({ reactions: [...state.reactions.filter((r) => !same(r)), op] });
      runReaction(op);
    },
    retryReaction(opId: number): void {
      const op = state.reactions.find((r) => r.opId === opId);
      if (op?.status !== "failed") return;
      patchOp(opId, { status: "sending", error: null });
      runReaction(op);
    },
    dropReaction,
    /** A poll that started after a reaction was saved already carries it. */
    settleReactions(conversation: string, polledAt: number): void {
      state.reactions.filter((r) => r.conversation === conversation && r.status === "done" && r.doneAt < polledAt).forEach((r) => dropReaction(r.opId));
    },
    /** Something would be lost if the window were freed now. */
    hasUnsent: (): boolean => state.messages.some((m) => m.status === "sending" || (m.status === "failed" && !isFinalError(m.error))),
  };
}

/** Whether the server's list already holds this message. */
export function isShown(m: OutMessage, server: ChatMessage[]): boolean {
  if (server.some((s) => s.clientId === m.clientId)) return true;
  // Saved, and the list already reaches past it (a server without client ids, or the message is gone).
  return m.serverId !== null && (server[server.length - 1]?.id ?? 0) >= m.serverId;
}

/** How a message on its way looks in the list. */
export function asMessage(m: OutMessage, from?: string): ChatMessage {
  const base = { id: m.tempId, clientId: m.clientId, mine: true, createdAt: m.createdAt, replyTo: m.replyTo, from };
  if (!m.file) return { ...base, kind: "text", text: m.text };
  const { name, mime, bytes, durationMs } = m.file;
  return { ...base, kind: "file", text: m.text, caption: m.text || null, attachment: { id: m.tempId, name, mime, size: bytes.length, durationMs } };
}

/** The server's reactions with what the player just asked on top. A failed one shows as before. */
export function applyReactions(server: ChatReaction[], ops: ReactionOp[]): ChatReaction[] {
  return ops
    .filter((op) => op.status !== "failed")
    .reduce((all, op) => {
      const rest = all.filter((r) => !(r.mine && r.messageId === op.messageId && r.emoji === op.emoji));
      return op.on ? [...rest, { messageId: op.messageId, emoji: op.emoji, mine: true }] : rest;
    }, server);
}

export const outbox = createOutbox();
