import { useCallback, useEffect, useRef, useState } from "react";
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
  /** False until the first answer. */
  loaded: boolean;
  error: AppError | null;
  /** Ask now (after sending, reacting or a retry). */
  refresh: () => void;
  setReaction: (messageId: number, emoji: string, on: boolean) => void;
}

/** One conversation, polled only while the window is visible and more slowly the longer nothing happens. */
export function useConversation<T extends boolean | string[]>(key: string, load: (after: number) => Promise<Page<T>>, nobody: T): Conversation<T> {
  const loader = useRef(load);
  loader.current = load;
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [reactions, setReactions] = useState<ChatReaction[]>([]);
  const [typing, setTyping] = useState<T>(nobody);
  const [files, setFiles] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const kick = useRef<() => void>(() => undefined);

  useEffect(() => {
    let alive = true;
    let timer = 0;
    let running = false;
    let again = false;
    let after = 0;
    let lastActivity = Date.now();

    const poll = async () => {
      window.clearTimeout(timer);
      if (!alive || document.hidden) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      let more = false;
      try {
        const page = await loader.current(after);
        if (!alive) return;
        if (page.messages.length) {
          after = Math.max(after, ...page.messages.map((m) => m.id));
          lastActivity = Date.now();
          setMessages((cur) => mergeMessages(cur, page.messages));
        }
        if (Array.isArray(page.typing) ? page.typing.length : page.typing) lastActivity = Date.now();
        more = page.messages.length >= 100;
        setReactions(page.reactions);
        setTyping(page.typing);
        setFiles(page.files);
        setLoaded(true);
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

  const refresh = useCallback(() => kick.current(), []);
  const setReaction = useCallback((messageId: number, emoji: string, on: boolean) => {
    setReactions((cur) => {
      const rest = cur.filter((r) => !(r.mine && r.messageId === messageId && r.emoji === emoji));
      return on ? [...rest, { messageId, emoji, mine: true }] : rest;
    });
  }, []);
  return { messages, reactions, typing, files, loaded, error, refresh, setReaction };
}
