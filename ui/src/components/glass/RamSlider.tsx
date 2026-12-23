import { useId } from "react";
import type { CSSProperties } from "react";
import { formatGb } from "../../lib/format";
import { tx, useLanguage } from "../../lib/language";
import { RAM_MIN_MB, RAM_STEP_MB, ramCapMb } from "../../lib/ram";

interface Props {
  valueMb: number;
  totalMb: number;
  disabled?: boolean;
  title?: string;
  onChange: (mb: number) => void;
}

/**
 * The track spans the whole system memory. The thumb stops at total minus a 2 GB
 * reserve; the hatched tail marks the part left to the system.
 */
export function RamSlider({ valueMb, totalMb, disabled, title, onChange }: Props) {
  const id = useId();
  const { language } = useLanguage();
  const cap = ramCapMb(totalMb);
  const total = Math.max(cap, Math.floor(totalMb / 1024) * 1024);
  const v = Math.min(Math.max(valueMb, RAM_MIN_MB), cap);
  const pct = ((v - RAM_MIN_MB) / (cap - RAM_MIN_MB)) * 100;
  const usable = total > RAM_MIN_MB ? ((cap - RAM_MIN_MB) / (total - RAM_MIN_MB)) * 100 : 100;
  const hasReserve = total > cap;

  return (
    <div className="ram">
      <div className="ram-head">
        <label htmlFor={id}>
          {title ?? tx(language, "Memory", "Memoria")}: <b>{formatGb(v, language)}</b>
        </label>
        <span className="ram-max" title={tx(language, "Total system memory", "Memoria total del sistema")}>{formatGb(total, language)}</span>
      </div>
      <div className="ram-track" style={{ "--usable": `${usable}%` } as CSSProperties}>
        <input
          id={id}
          className="range"
          type="range"
          min={RAM_MIN_MB}
          max={cap}
          step={RAM_STEP_MB}
          value={v}
          disabled={disabled}
          style={{ "--pct": `${pct}%` } as CSSProperties}
          aria-valuetext={formatGb(v, language)}
          aria-describedby={hasReserve ? `${id}-note` : undefined}
          onChange={(e) => onChange(Number(e.target.value))}
        />
        {hasReserve && <span className="ram-reserve" aria-hidden="true" />}
      </div>
      {hasReserve && (
        <p id={`${id}-note`} className="sr-only">
          {tx(language, `Maximum ${formatGb(cap, language)}. The last ${formatGb(total - cap, language)} stay free for the system.`, `Máximo ${formatGb(cap, language)}. Los últimos ${formatGb(total - cap, language)} quedan libres para el sistema.`)}
        </p>
      )}
    </div>
  );
}
