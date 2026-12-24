import { useEffect, useState } from "react";
import { ipc } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { SharedProgress } from "../../lib/types";

const mb = (n: number) => `${(n / 1_048_576).toFixed(n < 10_485_760 ? 1 : 0)} MB`;

/** What is going up or down for one server; `fallback` until the first piece is counted. */
export function TransferStatus({ id, fallback }: { id: string; fallback: string }) {
  const { language } = useLanguage();
  const [p, setP] = useState<SharedProgress | null>(null);
  useEffect(() => ipc.onSharedProgress((next) => next.id === id && setP(next)), [id]);
  const text = !p
    ? fallback
    : `${p.stage === "share-upload" ? tx(language, "Sending", "Enviando") : tx(language, "Receiving", "Recibiendo")} ${mb(p.bytesDone)}${p.bytesTotal > 0 ? ` / ${mb(p.bytesTotal)}` : ""}`;
  return <p className="field-hint" role="status">{text}</p>;
}
