/** How long someone has been connected, counted up every second. */
import { useEffect, useState } from "react";
import { elapsed } from "../../lib/call";

export function Elapsed({ since }: { since?: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => !document.hidden && setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  return since === undefined ? null : <time className="elapsed">{elapsed(now - since)}</time>;
}
