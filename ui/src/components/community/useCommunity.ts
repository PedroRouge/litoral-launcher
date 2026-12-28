import { useCallback, useEffect, useRef, useState } from "react";
import { cache } from "../../lib/cache";
import { stampVoice } from "../../lib/community";
import { ipc, toAppError } from "../../lib/ipc";
import type { AppError } from "../../lib/ipc";
import { pollMs, useLightMode } from "../../lib/lightMode";
import type { CommunityDetail } from "../../lib/types";

const EVERY_MS = 20_000;

interface Community {
  detail: CommunityDetail | null;
  error: AppError | null;
  refresh: () => void;
  /** A channel was just read: its counter goes without asking again. */
  markRead: (channelId: number) => void;
}

/**
 * The open community: channels, members and who is online. What was last seen shows at once;
 * the server is asked only while the screen is up and visible.
 */
export function useCommunity(id: number | null): Community {
  const [state, setState] = useState<{ detail: CommunityDetail | null; error: AppError | null }>({ detail: null, error: null });
  const [lightMode] = useLightMode();
  const kick = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (id === null) return;
    let alive = true;
    let latest = 0;
    const load = () => {
      if (document.hidden) return;
      const turn = ++latest;
      ipc.communityDetail(id).then(
        (answer) => {
          if (!alive || turn !== latest) return;
          const detail = stampVoice(answer, Date.now(), cache.detail(id));
          cache.putDetail(detail);
          setState({ detail, error: null });
        },
        // A hiccup keeps what is on screen; being out of the community does not.
        (e) => {
          if (!alive || turn !== latest) return;
          const error = toAppError(e);
          if (error.code === "not_found") cache.dropDetail(id);
          setState((s) => ({ detail: error.code === "not_found" ? null : s.detail, error }));
        },
      );
    };
    kick.current = load;
    load();
    const timer = window.setInterval(load, pollMs(EVERY_MS));
    document.addEventListener("visibilitychange", load);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [id, lightMode]);

  const refresh = useCallback(() => kick.current(), []);
  const markRead = useCallback((channelId: number) => {
    setState((s) => {
      const from = s.detail?.channels.some((c) => c.id === channelId) ? s.detail : id === null ? null : cache.detail(id);
      if (!from?.channels.some((c) => c.id === channelId && c.unread > 0)) return s;
      const detail = { ...from, channels: from.channels.map((c) => (c.id === channelId ? { ...c, unread: 0 } : c)) };
      cache.putDetail(detail);
      return { ...s, detail };
    });
  }, [id]);
  // Never show the previous community while the next one loads.
  const detail = state.detail?.id === id ? state.detail : id === null ? null : cache.detail(id);
  return { detail, error: state.error, refresh, markRead };
}
