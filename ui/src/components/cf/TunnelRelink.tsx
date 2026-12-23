import { tx, useLanguage } from "../../lib/language";
import { Button } from "../glass/Glass";
import { AlertIcon } from "../glass/Icons";

/** Shown when playit.gg rejected the saved link: the launcher already dropped it, sharing again links anew. */
export function TunnelRelink({ busy, onRelink }: { busy: boolean; onRelink: () => void }) {
  const { language } = useLanguage();
  return (
    <div className="notice notice-warn" role="alert">
      <AlertIcon width={16} height={16} />
      <p>{tx(language, "playit.gg no longer accepts this launcher's saved link, so it was removed. Link it again and approve it in the browser.", "playit.gg ya no acepta la vinculación guardada de este launcher, así que se borró. Vinculalo de nuevo y aprobalo en el navegador.")}</p>
      <Button variant="primary" disabled={busy} onClick={onRelink}>{tx(language, "Link again", "Vincular de nuevo")}</Button>
    </div>
  );
}
