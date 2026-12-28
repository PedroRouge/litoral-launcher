import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ipc, prefs } from "../lib/ipc";
import { DEFAULT_LITORAL_SERVER } from "../lib/litoral";
import { pollMs, useLightMode } from "../lib/lightMode";
import { readNews, serverStore, writeNews } from "../lib/server";
import type { ServerStatus, StoredNews } from "../lib/server";

export function useServerState() {
  return useSyncExternalStore(serverStore.subscribe, serverStore.get);
}

const address = () => {
  const saved = prefs.loadLitoralServer() || DEFAULT_LITORAL_SERVER;
  return /^https?:\/\//.test(saved) ? saved : `https://${saved}`;
};

/** News: the stored copy at once, then the server only when it says something changed. */
export function useNews() {
  const { status } = useServerState();
  const [stored, setStored] = useState<StoredNews | null>(() => readNews(window.localStorage));
  const [phase, setPhase] = useState<"loading" | "ready" | "offline">("loading");
  const storedRef = useRef(stored);
  storedRef.current = stored;

  const load = useCallback(() => {
    setPhase("loading");
    ipc.litoralPublic(address(), "news").then(
      (answer) => {
        const news = answer as StoredNews;
        writeNews(window.localStorage, news);
        setStored(news);
        setPhase("ready");
      },
      () => setPhase("offline"),
    );
  }, []);

  useEffect(load, [load]);
  const rev = status?.newsRev;
  useEffect(() => {
    if (rev !== undefined && storedRef.current && rev !== storedRef.current.rev) load();
  }, [rev, load]);

  return { news: stored?.news ?? null, phase, retry: load };
}

/** The public status, for when nobody is signed in; signed in, it also arrives with every inbox check. */
export function usePublicStatus() {
  const [lightMode] = useLightMode();
  useEffect(() => {
    const pull = () => {
      if (document.hidden) return;
      ipc.litoralPublic(address(), "status").then((s) => serverStore.status(s as ServerStatus), () => undefined);
    };
    pull();
    const timer = window.setInterval(pull, pollMs(5 * 60_000));
    return () => window.clearInterval(timer);
  }, [lightMode]);
}
