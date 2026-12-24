import { useCallback, useEffect, useRef, useState } from "react";
import { ipc, toAppError } from "../../lib/ipc";
import type { AppError } from "../../lib/ipc";
import type { CommunityDetail } from "../../lib/types";

const EVERY_MS = 20_000;

/** The open community: channels, members and who is online. Asked only while the screen is up and visible. */
export function useCommunity(id: number | null): { detail: CommunityDetail | null; error: AppError | null; refresh: () => void } {
  const [state, setState] = useState<{ detail: CommunityDetail | null; error: AppError | null }>({ detail: null, error: null });
  const kick = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (id === null) return;
    let alive = true;
    let latest = 0;
    const load = () => {
      if (document.hidden) return;
      const turn = ++latest;
      ipc.communityDetail(id).then(
        (detail) => alive && turn === latest && setState({ detail, error: null }),
        // A hiccup keeps what is on screen; being out of the community does not.
        (e) => {
          if (!alive || turn !== latest) return;
          const error = toAppError(e);
          setState((s) => ({ detail: error.code === "not_found" ? null : s.detail, error }));
        },
      );
    };
    kick.current = load;
    load();
    const timer = window.setInterval(load, EVERY_MS);
    document.addEventListener("visibilitychange", load);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [id]);

  const refresh = useCallback(() => kick.current(), []);
  // Never show the previous community while the next one loads.
  return { detail: state.detail?.id === id ? state.detail : null, error: state.error, refresh };
}
