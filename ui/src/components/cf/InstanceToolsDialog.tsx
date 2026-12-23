import { useEffect, useMemo, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { ipc, toAppError } from "../../lib/ipc";
import { formatGb } from "../../lib/format";
import { tx, useLanguage } from "../../lib/language";
import type { Instance, PerfProfile, PerfRec } from "../../lib/types";
import { Button, Dialog, Segmented } from "../glass/Glass";
import { HelpPanel } from "./HelpPanel";
import { PackPanel } from "./PackPanel";
import { RamAdvice } from "./RamAdvice";
import { WorldBackups } from "./WorldBackups";
import type { BackupSource } from "./WorldBackups";

type Tab = "perf" | "backups" | "pack" | "help";

const PROFILE_TEXT: Record<PerfProfile, { en: string; es: string; en2: string; es2: string }> = {
  light: { en: "Light", es: "Ligero", en2: "Leaves memory for the rest of your PC.", es2: "Deja memoria libre para el resto de tu PC." },
  balanced: { en: "Balanced", es: "Equilibrado", en2: "What this instance needs to run smoothly.", es2: "Lo que esta instancia necesita para andar fluida." },
  max: { en: "Maximum", es: "Máximo", en2: "More memory, and the ZGC collector on Java 21+.", es2: "Más memoria y el recolector ZGC en Java 21 o superior." },
};

/** Performance profiles, world backups and modpack updates of one instance. */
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

  const source = useMemo<BackupSource>(() => ({
    worlds: () => ipc.backupWorlds(inst.id),
    list: () => ipc.backupList(inst.id),
    create: (w) => ipc.backupCreate(inst.id, w),
    restore: (b) => ipc.backupRestore(inst.id, b),
    remove: (b) => ipc.backupDelete(inst.id, b),
  }), [inst.id]);

  return (
    <Dialog wide title={t(`Tools · ${inst.name}`, `Herramientas · ${inst.name}`)} onClose={onClose} footer={<Button onClick={onClose}>{t("Close", "Cerrar")}</Button>}>
      <Segmented
        label={t("Section", "Sección")}
        value={tab}
        onChange={(v) => { setTab(v); setErr(null); setNote(null); }}
        options={[{ value: "perf", label: t("Performance", "Rendimiento") }, { value: "backups", label: t("World backups", "Copias de mundos") }, { value: "pack", label: "Modpack" }, { value: "help", label: t("Diagnosis", "Diagnóstico") }]}
      />
      {tab === "perf" && (
        <div className="tools-pane">
          <p className="muted">{t(`Memory is picked from this PC and from the ${inst.modCount} mods in the instance. Now: ${formatGb(ram, language)}.`, `La memoria se elige según esta PC y los ${inst.modCount} mods de la instancia. Ahora: ${formatGb(ram, language)}.`)}</p>
          <RamAdvice kind="instance" id={inst.id} currentMb={ram} disabled={busyGame} onApplied={() => void refreshInstances().then((l) => setRam(l.find((i) => i.id === inst.id)?.ramMb ?? ram))} />
          <div className="prof-grid" role="radiogroup" aria-label={t("Performance profile", "Perfil de rendimiento")}>
            {recs.map((r) => {
              const tt = PROFILE_TEXT[r.profile];
              return (
                <button key={r.profile} type="button" role="radio" aria-checked={profile === r.profile} className="prof" data-on={profile === r.profile}
                  disabled={busyGame} onClick={() => void apply(r.profile)}>
                  <strong>{t(tt.en, tt.es)}</strong>
                  <span className="prof-ram">{formatGb(r.ramMb, language)}{r.preset === "zgc" ? " · ZGC" : ""}</span>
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
          <WorldBackups
            source={source}
            emptyText={t("This instance has no worlds yet.", "Esta instancia todavía no tiene mundos.")}
            restoreBlocked={busyGame ? t("Close the game to restore a copy.", "Cerrá el juego para restaurar una copia.") : null}
          />
        </div>
      )}
      {tab === "pack" && (
        <div className="tools-pane">
          <PackPanel inst={inst} />
        </div>
      )}
      {tab === "help" && (
        <div className="tools-pane">
          <HelpPanel target={{ kind: "instance", id: inst.id, name: inst.name }} onLeave={onClose} />
        </div>
      )}
      {note && <p className="tools-note" role="status">{note}</p>}
      {err && <p className="form-err" role="alert">{err}</p>}
    </Dialog>
  );
}
