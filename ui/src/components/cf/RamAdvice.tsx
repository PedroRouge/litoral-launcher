import { useCallback, useEffect, useRef, useState } from "react";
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
  // Once used it stays on screen: removing the pressed button would drop the focus.
  const [touched, setTouched] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    let alive = true;
    ipc.ramAdvice(kind, id).then(
      (a) => { if (alive) { setAdvice(a); setErr(null); } },
      (e) => { if (alive) setErr(toAppError(e).message); },
    );
    return () => { alive = false; };
  }, [kind, id]);
  useEffect(load, [load, currentMb]);
  // A button that is gone after applying hands the focus to its block.
  useEffect(() => {
    if (touched && document.activeElement === document.body) box.current?.focus();
  }, [touched, advice]);

  if (err && !advice) return quiet ? null : <p className="field-hint field-hint-err" role="alert">{err}</p>;
  if (!advice) return quiet ? null : <p className="field-hint" role="status">{t("Checking memory", "Calculando memoria")}</p>;

  // With a partner, never suggest a figure that would not fit next to it.
  const target = advice.togetherMb;
  const differs = Math.abs(target - currentMb) >= 1024;
  if (quiet && !touched && !advice.over && !differs) return null;

  // What the partner can keep if this one gets `target`.
  const partnerTarget = Math.max(2048, Math.floor((advice.budgetMb - target) / 512) * 512);
  const lowerPartner = advice.over && advice.partnerId !== null && (advice.partnerMb ?? 0) > partnerTarget;

  // Only ever called from a button.
  const setMemory = async (who: TargetKind, whoId: string, mb: number) => {
    if (busy) return;
    setBusy(true);
    setTouched(true);
    setErr(null);
    try {
      if (who === "server") await ipc.serverSetRam(whoId, mb);
      else await updateInstance(whoId, { ramMb: mb });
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
    <div className="ram-advice" ref={box} tabIndex={-1}>
      <p>
        {t(`Recommended: ${gb(target)}`, `Recomendada: ${gb(target)}`)}
        {(target > currentMb || (advice.over && target !== currentMb)) && (
          <button type="button" className="link" disabled={disabled} aria-disabled={busy || undefined} onClick={() => void setMemory(kind, id, target)}>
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
      {lowerPartner && advice.partnerId !== null && (
        <p>
          <button
            type="button"
            className="link ram-advice-partner"
            disabled={disabled}
            aria-disabled={busy || undefined}
            onClick={() => void setMemory(kind === "server" ? "instance" : "server", advice.partnerId ?? "", partnerTarget)}
          >
            {t(`Lower ${advice.partnerName} to ${gb(partnerTarget)}`, `Bajar ${advice.partnerName} a ${gb(partnerTarget)}`)}
          </button>
        </p>
      )}
      {err && <p className="field-hint field-hint-err" role="alert">{err}</p>}
    </div>
  );
}
