import { useState } from "react";
import { tx, useLanguage } from "../../lib/language";
import type { ModBackup } from "../../lib/types";
import { Button } from "../glass/Glass";
import { useInlineConfirm } from "../../lib/inlineConfirm";

/** Copies taken before mods were updated or removed. */
export function ModBackups({ backups, disabled, onRestore }: { backups: ModBackup[]; disabled: boolean; onRestore: (b: ModBackup) => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [confirm, setConfirm] = useState<string | null>(null);
  useInlineConfirm(confirm !== null, () => setConfirm(null));
  if (backups.length === 0) return null;
  return (
    <details className="imod-backups">
      <summary>{t(`Restore removed or previous files (${backups.length})`, `Restaurar archivos quitados o anteriores (${backups.length})`)}</summary>
      <ul className="imod-list">
        {backups.map((b) => (
          <li key={b.id} className="imod">
            <span className="imod-text">
              <strong>
                {b.reason === "remove" ? t("Removed", "Quitado") : t("Updated", "Actualizado")} · {new Date(b.createdMs).toLocaleString(language === "es" ? "es-AR" : "en-US")}
              </strong>
              <small title={b.names.join(", ")}>{b.names.join(", ")}</small>
            </span>
            {confirm === b.id ? (
              <span className="imod-actions">
                <Button onClick={() => setConfirm(null)}>{t("Cancel", "Cancelar")}</Button>
                <Button variant="primary" disabled={disabled} onClick={() => { setConfirm(null); onRestore(b); }}>{t("Restore", "Restaurar")}</Button>
              </span>
            ) : (
              <Button disabled={disabled} onClick={() => setConfirm(b.id)}>{t("Restore…", "Restaurar…")}</Button>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
