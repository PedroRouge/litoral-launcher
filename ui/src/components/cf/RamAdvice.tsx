import { useCallback, useEffect, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { formatGb } from "../../lib/format";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { RamAdvice as Advice, TargetKind } from "../../lib/types";

interface Props {
  kind: TargetKind;
  id: string;
  /** Memory as the caller sees it now: a change asks for new advice. */
  currentMb: number;
  disabled?: boolean;
  /** Only show when there is something to change. */
  quiet?: boolean;
  onApplied?: () => void;
}

/** Recommended memory for an instance or server, with a button to apply it. Never changes it alone. */
export function RamAdvice({ kind, id, currentMb, disabled, quiet, onApplied }: Props) {
  const { updateInstance } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [advice, setAdvice] = useState<Advice | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    let alive = true;
    ipc.ramAdvice(kind, id).then(
      (a) => { if (alive) { setAdvice(a); setErr(null); } },
      (e) => { if (alive) setErr(toAppError(e).message); },
    );
    return () => { alive = false; };
  }, [kind, id]);
  useEffect(load, [load, currentMb]);

  if (err) return quiet ? null : <p className="field-hint field-hint-err" role="alert">{err}</p>;
  if (!advice) return quiet ? null : <p className="field-hint" role="status">{t("Checking memory", "Calculando memoria")}</p>;

  const target = advice.over ? advice.togetherMb : advice.recommendedMb;
  const differs = Math.abs(target - currentMb) >= 1024;
  if (quiet && !advice.over && !differs) return null;

  const apply = async () => {
    setBusy(true);
    try {
      if (kind === "server") await ipc.serverSetRam(id, target);
      else await updateInstance(id, { ramMb: target });
      onApplied?.();
      load();
    } catch (e) {
      setErr(toAppError(e).message);
    } finally {
      setBusy(false);
    }
  };
  const gb = (mb: number) => formatGb(mb, language);

  return (
    <div className="ram-advice">
      <p>
        {t(`Recommended: ${gb(target)}`, `Recomendada: ${gb(target)}`)}
        {target !== currentMb && (
          <button type="button" className="link" disabled={disabled || busy} onClick={() => void apply()}>
            {t("Apply", "Aplicar")}
          </button>
        )}
      </p>
      {advice.over && advice.partnerName && advice.partnerMb !== null && (
        <p className="ram-advice-warn" role="alert">
          {t(
            `With ${advice.partnerName} (${gb(advice.partnerMb)}) that is ${gb(currentMb + advice.partnerMb)}; this PC has ${gb(advice.budgetMb)} to spare.`,
            `Con ${advice.partnerName} (${gb(advice.partnerMb)}) suman ${gb(currentMb + advice.partnerMb)}; esta PC tiene ${gb(advice.budgetMb)} disponibles.`,
          )}
        </p>
      )}
    </div>
  );
}
