import { useCallback, useEffect, useState } from "react";
import { formatBytes, formatDate } from "../../lib/format";
import { toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { WorldBackup } from "../../lib/types";
import { Button } from "../glass/Glass";
import { useInlineConfirm } from "../../lib/inlineConfirm";

const REASON = {
  manual: { en: "Manual", es: "Manual" },
  auto: { en: "Automatic", es: "Automática" },
  "before-restore": { en: "Before a restore", es: "Antes de restaurar" },
  "before-sync": { en: "Before a friend's changes", es: "Antes de los cambios de un amigo" },
} as const;

/** Where the worlds and copies come from: an instance or a server. */
export interface BackupSource {
  worlds: () => Promise<string[]>;
  list: () => Promise<WorldBackup[]>;
  create: (world: string) => Promise<WorldBackup>;
  restore: (id: string) => Promise<WorldBackup>;
  remove: (id: string) => Promise<void>;
}

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; worlds: string[]; backups: WorldBackup[] };

interface Props {
  /** Must be stable between renders (memoise it). */
  source: BackupSource;
  emptyText: string;
  /** Why copies cannot be made now (server running); null when they can. */
  createBlocked?: string | null;
  /** Why copies cannot be restored now; null when they can. */
  restoreBlocked?: string | null;
}

export function WorldBackups({ source, emptyText, createBlocked = null, restoreBlocked = null }: Props) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [data, setData] = useState<Load>({ status: "loading" });
  const [working, setWorking] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ id: string; what: "restore" | "delete" } | null>(null);
  useInlineConfirm(confirm !== null, () => setConfirm(null));
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [worlds, backups] = await Promise.all([source.worlds(), source.list()]);
      setData({ status: "ready", worlds, backups });
    } catch (e) {
      setData({ status: "error", message: toAppError(e).message });
    }
  }, [source]);
  useEffect(() => { void load(); }, [load]);

  const run = async (key: string, f: () => Promise<unknown>, done: string) => {
    setErr(null);
    setNote(null);
    setWorking(key);
    try {
      await f();
      setNote(done);
      await load();
    } catch (e) {
      setErr(toAppError(e).message);
    } finally {
      setWorking(null);
      setConfirm(null);
    }
  };

  if (data.status === "loading") return <p className="muted" role="status">{t("Loading copies", "Cargando copias")}</p>;
  if (data.status === "error") {
    return (
      <p className="form-err" role="alert">
        {data.message} <button type="button" className="link" onClick={() => { setData({ status: "loading" }); void load(); }}>{t("Retry", "Reintentar")}</button>
      </p>
    );
  }

  return (
    <>
      {data.worlds.length === 0 ? (
        <p className="muted">{emptyText}</p>
      ) : (
        <div className="bk-worlds">
          {data.worlds.map((w) => (
            <div key={w} className="bk-row">
              <b>{w}</b>
              <Button disabled={working !== null || createBlocked !== null} onClick={() => void run(`new-${w}`, () => source.create(w), t("Backup saved.", "Copia guardada."))}>
                {working === `new-${w}` ? t("Saving…", "Guardando…") : t("Back up now", "Copiar ahora")}
              </Button>
            </div>
          ))}
        </div>
      )}
      <h3 className="tools-h">{t("Saved copies", "Copias guardadas")}</h3>
      {data.backups.length === 0 ? <p className="muted">{t("No copies yet.", "Todavía no hay copias.")}</p> : (
        <ul className="bk-list">
          {data.backups.map((b) => (
            <li key={b.id} className="bk-row">
              <span className="bk-main"><b>{b.world}</b><small>{formatDate(new Date(b.created * 1000).toISOString(), language)} · {formatBytes(b.size, language)} · {t(REASON[b.reason].en, REASON[b.reason].es)}{b.partial ? ` · ${t("partial", "parcial")}` : ""}</small></span>
              {confirm?.id === b.id ? (
                <span className="bk-actions">
                  {confirm.what === "restore" ? (
                    <Button variant="primary" disabled={working !== null} onClick={() => void run(b.id, () => source.restore(b.id), t("World restored. The previous state was saved too.", "Mundo restaurado. El estado anterior también quedó guardado."))}>{t("Restore", "Restaurar")}</Button>
                  ) : (
                    <Button variant="danger" disabled={working !== null} onClick={() => void run(b.id, () => source.remove(b.id), t("Copy deleted.", "Copia borrada."))}>{t("Delete", "Borrar")}</Button>
                  )}
                  <Button onClick={() => setConfirm(null)}>{t("Cancel", "Cancelar")}</Button>
                </span>
              ) : (
                <span className="bk-actions">
                  <Button disabled={working !== null || restoreBlocked !== null} onClick={() => setConfirm({ id: b.id, what: "restore" })}>{t("Restore…", "Restaurar…")}</Button>
                  <Button disabled={working !== null} onClick={() => setConfirm({ id: b.id, what: "delete" })}>{t("Delete…", "Borrar…")}</Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {confirm?.what === "restore" && <p className="muted">{t("Restoring replaces the current world with this copy. The current state is saved first, so you can undo it.", "Restaurar reemplaza el mundo actual por esta copia. Antes se guarda el estado actual, así que se puede deshacer.")}</p>}
      {confirm?.what === "delete" && <p className="muted">{t("A deleted copy cannot be recovered.", "Una copia borrada no se puede recuperar.")}</p>}
      {(createBlocked ?? restoreBlocked) && <p className="field-hint field-hint-err" role="alert">{createBlocked ?? restoreBlocked}</p>}
      {note && <p className="tools-note" role="status">{note}</p>}
      {err && <p className="form-err" role="alert">{err}</p>}
    </>
  );
}
