import { useEffect, useState } from "react";
import { ipc } from "../lib/ipc";
import type { ServerInfo } from "../lib/types";

/** Hosted servers that are not off, including one that stayed on while the launcher was closed. */
export function useHostedServers(): ServerInfo[] {
  const [servers, setServers] = useState<ServerInfo[]>([]);
  useEffect(() => {
    let alive = true;
    // A failed read keeps what was shown: the Servers screen is where its error is told.
    const look = () => void ipc.serverList().then((l) => alive && setServers(l.filter((s) => s.status !== "stopped")), () => undefined);
    look();
    const off = ipc.onServerState(look);
    return () => {
      alive = false;
      off();
    };
  }, []);
  return servers;
}
