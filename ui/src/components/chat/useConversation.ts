import { useCallback, useEffect, useRef, useState } from "react";
import { cache } from "../../lib/cache";
import { mergeMessages, pollDelay } from "../../lib/chat";
import { toAppError } from "../../lib/ipc";
import type { AppError } from "../../lib/ipc";
import type { ChatMessage, ChatReaction } from "../../lib/types";

/** One answer of the server; `T` is how it says who is typing. */
export interface Page<T> {
  messages: ChatMessage[];
  reactions: ChatReaction[];
  typing: T;
  files: boolean;
}

export interface Conversation<T = unknown> {
  messages: ChatMessage[];
  reactions: ChatReaction[];
  typing: T;
  files: boolean;
  /** `performance.now()` when the last applied request left. */
  polledAt: number;
  /** True once there is something to show: the last answer seen, or the first one. */
  loaded: boolean;
  /** True after the server answered this time, which is what marks the messages read. */
  synced: boolean;
  error: AppError | null;
  /** Ask now (after sending or a retry). */
  refresh: () => void;
}

/** One conversation, polled only while the window is visible and more slowly the longer nothing happens. */
export function useConversation<T extends boolean | string[]>(key: string, load: (after: number) => Promise<Page<T>>, nobody: T): Conversation<T> {
  const loader = useRef(load);
  loader.current = load;
  // Callers remount per conversation, so the cache is read once.
  const [seen] = useState(() => cache.conversation(key));
  const [messages, setMessages] = useState<ChatMessage[]>(seen?.messages ?? []);
  const [reactions, setReactions] = useState<ChatReaction[]>(seen?.reactions ?? []);
  const [typing, setTyping] = useState<T>(nobody);
  const [files, setFiles] = useState(seen?.files ?? true);
  const [polledAt, setPolledAt] = useState(0);
  const [synced, setSynced] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const kick = useRef<() => void>(() => undefined);

  useEffect(() => {
    let alive = true;
    let timer = 0;
    let running = false;
    let again = false;
    let after = 0;
    let lastActivity = Date.now();
    let first = true;

    const poll = async () => {
      window.clearTimeout(timer);
      if (!alive || document.hidden) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      let more = false;
      const sentAt = performance.now();
      try {
        const page = await loader.current(after);
        if (!alive) return;
        if (page.messages.length) {
          after = Math.max(after, ...page.messages.map((m) => m.id));
          lastActivity = Date.now();
        }
        // The first answer is the newest page and replaces what the cache showed; later ones add to it.
        if (first) setMessages(mergeMessages([], page.messages));
        else if (page.messages.length) setMessages((cur) => mergeMessages(cur, page.messages));
        first = false;
        if (Array.isArray(page.typing) ? page.typing.length : page.typing) lastActivity = Date.now();
        more = page.messages.length >= 100;
        setReactions(page.reactions);
        setTyping(page.typing);
        setFiles(page.files);
        setPolledAt(sentAt);
        setSynced(true);
        setError(null);
      } catch (e) {
        if (alive) setError(toAppError(e));
      } finally {
        running = false;
        if (alive) {
          timer = window.setTimeout(() => void poll(), again || more ? 0 : pollDelay(Date.now() - lastActivity));
          again = false;
        }
      }
    };

    kick.current = () => {
      lastActivity = Date.now();
      void poll();
    };
    const onVisibility = () => (document.hidden ? window.clearTimeout(timer) : kick.current());
    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [key]);

  useEffect(() => {
    if (synced) cache.putConversation(key, { messages, reactions, files });
  }, [synced, key, messages, reactions, files]);

  const refresh = useCallback(() => kick.current(), []);
  return { messages, reactions, typing, files, polledAt, loaded: synced || !!seen, synced, error, refresh };
}
