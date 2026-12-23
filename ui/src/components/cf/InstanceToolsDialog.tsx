import { useCallback, useEffect, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { formatBytes, formatDate } from "../../lib/format";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { Instance, PerfProfile, PerfRec, WorldBackup } from "../../lib/types";
import { Button, Dialog, Segmented } from "../glass/Glass";

type Tab = "perf" | "backups";

const PROFILE_TEXT: Record<PerfProfile, { en: string; es: string; en2: string; es2: string }> = {
  light: { en: "Light", es: "Ligero", en2: "Leaves memory for the rest of your PC.", es2: "Deja memoria libre para el resto de tu PC." },
  balanced: { en: "Balanced", es: "Equilibrado", en2: "What this instance needs to run smoothly.", es2: "Lo que esta instancia necesita para andar fluida." },
  max: { en: "Maximum", es: "Máximo", en2: "More memory, and the ZGC collector on Java 21+.", es2: "Más memoria y el recolector ZGC en Java 21 o superior." },
};

const REASON = {
  manual: { en: "Manual", es: "Manual" },
  auto: { en: "Automatic", es: "Automática" },
  "before-restore": { en: "Before a restore", es: "Antes de restaurar" },
} as const;

/** Performance profiles and world backups of one instance. */
export function InstanceToolsDialog({ inst, initialTab = "perf", onClose }: { inst: Instance; initialTab?: Tab; onClose: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { gameBusy, refreshInstances } = useLauncher();
  const [tab, setTab] = useState<Tab>(initialTab);
  const busyGame = gameBusy(inst.id);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const fail = (e: unknown) => { setNote(null); setErr(toAppError(e).message); };

  /* performance */
  const [recs, setRecs] = useState<PerfRec[]>([]);
  const [profile, setProfile] = useState<PerfProfile | null>(inst.perfProfile ?? null);
  const [ram, setRam] = useState(inst.ramMb);
  useEffect(() => { ipc.perfRecommend(inst.id).then(setRecs, fail); }, [inst.id]);
  const apply = async (p: PerfProfile | null) => {
    setErr(null); setNote(null);
    try {
      const out = await ipc.perfApply(inst.id, p);
      setProfile(p); setRam(out.ramMb);
      await refreshInstances().catch(() => undefined);
      setNote(p ? t("Profile applied.", "Perfil aplicado.") : t("Back to manual memory.", "Volvió a memoria manual."));
    } catch (e) { fail(e); }
  };

  /* backups */
  const [worlds, setWorlds] = useState<string[]>([]);
  const [backups, setBackups] = useState<WorldBackup[]>([]);
  const [working, setWorking] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setWorlds(await ipc.backupWorlds(inst.id)); setBackups(await ipc.backupList(inst.id)); } catch (e) { fail(e); }
  }, [inst.id]);
  useEffect(() => { void load(); }, [load]);
  const run = async (key: string, f: () => Promise<unknown>, done: string) => {
    setErr(null); setNote(null); setWorking(key);
    try { await f(); setNote(done); await load(); } catch (e) { fail(e); } finally { setWorking(null); setConfirm(null); }
  };

  return (
    <Dialog wide title={t(`Tools · ${inst.name}`, `Herramientas · ${inst.name}`)} onClose={onClose} footer={<Button onClick={onClose}>{t("Close", "Cerrar")}</Button>}>
      <Segmented
        label={t("Section", "Sección")}
        value={tab}
        onChange={(v) => { setTab(v); setErr(null); setNote(null); }}
        options={[{ value: "perf", label: t("Performance", "Rendimiento") }, { value: "backups", label: t("World backups", "Copias de mundos") }]}
      />
      {tab === "perf" && (
        <div className="tools-pane">
          <p className="muted">{t(`Memory is picked from this PC and from the ${inst.modCount} mods in the instance. Now: ${(ram / 1024).toFixed(1)} GB.`, `La memoria se elige según esta PC y los ${inst.modCount} mods de la instancia. Ahora: ${(ram / 1024).toFixed(1)} GB.`)}</p>
          <div className="prof-grid" role="radiogroup" aria-label={t("Performance profile", "Perfil de rendimiento")}>
            {recs.map((r) => {
              const tt = PROFILE_TEXT[r.profile];
              return (
                <button key={r.profile} type="button" role="radio" aria-checked={profile === r.profile} className="prof" data-on={profile === r.profile}
                  disabled={busyGame} onClick={() => void apply(r.profile)}>
                  <strong>{t(tt.en, tt.es)}</strong>
                  <span className="prof-ram">{(r.ramMb / 1024).toFixed(r.ramMb % 1024 ? 1 : 0)} GB{r.preset === "zgc" ? " · ZGC" : ""}</span>
                  <small>{t(tt.en2, tt.es2)}</small>
                </button>
              );
            })}
          </div>
          {profile && <div className="row"><Button disabled={busyGame} onClick={() => void apply(null)}>{t("Set memory by hand", "Elegir la memoria a mano")}</Button></div>}
          {busyGame && <p className="field-hint field-hint-err" role="alert">{t("Close the game to change the profile.", "Cerrá el juego para cambiar el perfil.")}</p>}
        </div>
      )}
      {tab === "backups" && (
        <div className="tools-pane">
          {worlds.length === 0 ? (
            <p className="muted">{t("This instance has no worlds yet.", "Esta instancia todavía no tiene mundos.")}</p>
          ) : (
            <div className="bk-worlds">
              {worlds.map((w) => (
                <div key={w} className="bk-row">
                  <b>{w}</b>
                  <Button disabled={working !== null} onClick={() => void run(`new-${w}`, () => ipc.backupCreate(inst.id, w), t("Backup saved.", "Copia guardada."))}>
                    {working === `new-${w}` ? t("Saving…", "Guardando…") : t("Back up now", "Copiar ahora")}
                  </Button>
                </div>
              ))}
            </div>
          )}
          <h3 className="tools-h">{t("Saved copies", "Copias guardadas")}</h3>
          {backups.length === 0 ? <p className="muted">{t("No copies yet.", "Todavía no hay copias.")}</p> : (
            <ul className="bk-list">
              {backups.map((b) => (
                <li key={b.id} className="bk-row">
                  <span className="bk-main"><b>{b.world}</b><small>{formatDate(new Date(b.created * 1000).toISOString())} · {formatBytes(b.size)} · {t(REASON[b.reason].en, REASON[b.reason].es)}</small></span>
                  {confirm === b.id ? (
                    <span className="bk-actions">
                      <Button variant="primary" disabled={working !== null || busyGame} onClick={() => void run(b.id, () => ipc.backupRestore(inst.id, b.id), t("World restored. The previous state was saved too.", "Mundo restaurado. El estado anterior también quedó guardado."))}>{t("Restore", "Restaurar")}</Button>
                      <Button onClick={() => setConfirm(null)}>{t("Cancel", "Cancelar")}</Button>
                    </span>
                  ) : (
                    <span className="bk-actions">
                      <Button disabled={working !== null || busyGame} onClick={() => setConfirm(b.id)}>{t("Restore…", "Restaurar…")}</Button>
                      <Button disabled={working !== null} onClick={() => void run(b.id, () => ipc.backupDelete(inst.id, b.id), t("Copy deleted.", "Copia borrada."))}>{t("Delete", "Borrar")}</Button>
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {confirm && <p className="muted">{t("Restoring replaces the current world with this copy. The current state is saved first, so you can undo it.", "Restaurar reemplaza el mundo actual por esta copia. Antes se guarda el estado actual, así que se puede deshacer.")}</p>}
          {busyGame && <p className="field-hint field-hint-err" role="alert">{t("Close the game to restore a copy.", "Cerrá el juego para restaurar una copia.")}</p>}
        </div>
      )}
      {note && <p className="tools-note" role="status">{note}</p>}
      {err && <p className="form-err" role="alert">{err}</p>}
    </Dialog>
  );
}
