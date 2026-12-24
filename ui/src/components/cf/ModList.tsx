import { useState } from "react";
import { tx, useLanguage } from "../../lib/language";
import type { ModRow } from "../../lib/modRows";
import { Button } from "../glass/Glass";
import { TrashIcon } from "../glass/Icons";
import { useInlineConfirm } from "../../lib/inlineConfirm";

interface Props {
  rows: ModRow[];
  locked: boolean;
  /** Key of the row being removed. */
  removing: string | null;
  onUpdate: (row: ModRow) => void;
  onRemove: (row: ModRow) => void;
}

export function ModList({ rows, locked, removing, onUpdate, onRemove }: Props) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [confirm, setConfirm] = useState<string | null>(null);
  useInlineConfirm(confirm !== null, () => setConfirm(null));
  if (rows.length === 0) return null;
  return (
    <ul className="imod-list" aria-label={t("Installed mods", "Mods instalados")}>
      {rows.map((m) => (
        <li key={m.key} className="imod" data-confirm={confirm === m.key || undefined}>
          {confirm === m.key ? (
            <>
              <span className="imod-text">
                <strong>{t(`Remove ${m.name}?`, `¿Quitar ${m.name}?`)}</strong>
                <small>{t("A copy is saved. Mods that depend on it may stop loading.", "Se guarda una copia. Los mods que dependan de este pueden dejar de cargar.")}</small>
              </span>
              <span className="imod-actions">
                <Button onClick={() => setConfirm(null)} disabled={removing === m.key}>{t("Cancel", "Cancelar")}</Button>
                <Button variant="danger" disabled={locked} onClick={() => { setConfirm(null); onRemove(m); }}>{t("Remove", "Quitar")}</Button>
              </span>
            </>
          ) : (
            <>
              <span className="imod-text">
                <strong title={m.name}>{m.name}</strong>
                <small title={m.fileName}>{m.update?.label ? `${m.fileName} → ${m.update.label}` : m.fileName}</small>
              </span>
              {m.dependency && <span className="tag-pill" data-kind="dep">{t("Dependency", "Dependencia")}</span>}
              {m.folder !== "mods" && <span className="tag-pill" data-kind="dep">{m.folder}</span>}
              {m.update && <Button disabled={locked} onClick={() => onUpdate(m)}>{t("Update", "Actualizar")}</Button>}
              <button type="button" className="icon-btn" aria-label={t(`Remove ${m.name}`, `Quitar ${m.name}`)} disabled={locked} onClick={() => setConfirm(m.key)}>
                <TrashIcon width={16} height={16} />
              </button>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}
