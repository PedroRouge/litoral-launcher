import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { tx, useLanguage } from "../../lib/language";
import type { ButtonHTMLAttributes, CSSProperties, KeyboardEvent as ReactKeyEvent, ReactNode } from "react";

/** Roving-tabindex arrow navigation shared by every radio-style group. */
export function radioKeys(e: ReactKeyEvent<HTMLElement>) {
  const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"];
  if (!keys.includes(e.key)) return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'));
  const cur = items.indexOf(document.activeElement as HTMLButtonElement);
  if (cur < 0 || items.length === 0) return;
  e.preventDefault();
  let n = cur;
  if (e.key === "Home") n = 0;
  else if (e.key === "End") n = items.length - 1;
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") n = (cur - 1 + items.length) % items.length;
  else n = (cur + 1) % items.length;
  const next = items[n];
  next?.focus();
  next?.click();
}

export interface RadioOption<T extends string> {
  value: T;
  label: string;
  /** Not selectable yet; shows a visible "Soon" tag. */
  soon?: boolean;
  /** A small always-visible tag next to the label ("Experimental"). */
  tag?: string;
}

function RadioGroup<T extends string>({
  value, options, onChange, label, className, itemClass, style,
}: {
  value: T | null;
  options: ReadonlyArray<RadioOption<T>>;
  onChange: (v: T) => void;
  label: string;
  className: string;
  itemClass: string;
  style?: CSSProperties;
}) {
  // One tab stop per group: the checked option, or the first enabled one when nothing is checked.
  const { language } = useLanguage();
  const stop = options.find((o) => o.value === value && !o.soon) ?? options.find((o) => !o.soon);
  return (
    <div className={className} role="radiogroup" aria-label={label} onKeyDown={radioKeys} style={style}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={itemClass}
          data-on={o.value === value}
          disabled={o.soon}
          tabIndex={o === stop ? 0 : -1}
          onClick={() => onChange(o.value)}
        >
          <span className="opt-label">{o.label}</span>
          {o.tag && <span className="opt-tag">{o.tag}</span>}
          {o.soon && <span className="soon">{tx(language, "Soon", "Pronto")}</span>}
        </button>
      ))}
    </div>
  );
}

export function Segmented<T extends string>(p: {
  value: T;
  options: ReadonlyArray<RadioOption<T>>;
  onChange: (v: T) => void;
  label: string;
}) {
  return <RadioGroup {...p} className="seg" itemClass="seg-item" />;
}

export function ChipGroup<T extends string>(p: {
  value: T | null;
  options: ReadonlyArray<RadioOption<T>>;
  onChange: (v: T) => void;
  label: string;
  className?: string;
  style?: CSSProperties;
}) {
  return <RadioGroup {...p} className={`chips ${p.className ?? ""}`} itemClass="chip" />;
}

export function Toggle({
  checked, onChange, label, disabled,
}: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="switch"
      data-on={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-knob" />
    </button>
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "glass" | "primary" | "danger" | "ghost";
  /** Feature not available yet: stays readable, shows a "Soon" tag, does nothing. */
  soon?: boolean;
};

export function Button({ variant = "glass", className = "", soon, children, onClick, ...rest }: BtnProps) {
  const { language } = useLanguage();
  return (
    <button
      type="button"
      {...rest}
      aria-disabled={soon || rest["aria-disabled"] || undefined}
      className={`btn btn-${variant} ${soon ? "is-soon" : ""} ${className}`}
      onClick={soon ? undefined : onClick}
    >
      {children}
      {soon && <span className="soon">{tx(language, "Soon", "Pronto")}</span>}
    </button>
  );
}

/** What opened the outermost dialog: where to go when what opened this one was inside another, now gone. */
let outerOpener: HTMLElement | null = null;

/**
 * The control that was just activated. A click does not always focus its button (Safari, WebKit
 * webviews, scripted clicks), so the focused element alone cannot say what opened a dialog.
 */
let lastClick: { el: HTMLElement; at: number } | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("click", (e) => {
    const el = (e.target as Element | null)?.closest<HTMLElement>("button, a[href], summary, [role=\"button\"]");
    if (el) lastClick = { el, at: performance.now() };
  }, true);
}

const canFocus = (el: HTMLElement | null): el is HTMLElement => !!el && el !== document.body && el.isConnected && !el.matches(":disabled");

export function Dialog({
  title, onClose, children, footer, wide, className,
}: { title: string; onClose: () => void; children: ReactNode; footer: ReactNode; wide?: boolean; className?: string }) {
  const titleId = useId();
  const ref = useRef<HTMLDivElement>(null);
  // Keep the latest handler without re-running the focus setup when the parent re-renders
  // (install progress re-renders dialogs many times a second).
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Read while rendering: by the time effects run, an `autoFocus` field inside already has the focus.
  const [prev] = useState(() => {
    const fresh = lastClick && performance.now() - lastClick.at < 500 && lastClick.el.isConnected ? lastClick.el : null;
    const at = fresh ?? (document.activeElement as HTMLElement | null);
    if (at && at !== document.body && !at.closest('[role="dialog"]')) outerOpener = at;
    return at;
  });

  useEffect(() => {
    const first = ref.current?.querySelector<HTMLElement>("input:not([disabled]), select:not([disabled]), button:not([disabled])");
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
      if (e.key !== "Tab" || !ref.current) return;
      const f = Array.from(
        ref.current.querySelectorAll<HTMLElement>(
          "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]",
        ),
      );
      const a = f[0];
      const b = f[f.length - 1];
      if (!a || !b) return;
      if (e.shiftKey && document.activeElement === a) { e.preventDefault(); b.focus(); }
      else if (!e.shiftKey && document.activeElement === b) { e.preventDefault(); a.focus(); }
    };
    document.addEventListener("keydown", onKey);
    // When the control that had the focus disappears (the trigger button of a phase that ends:
    // Install -> progress -> result), the focus falls to <body>. Hand it back to the dialog.
    const sel = "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]";
    const rescue = () => {
      const root = ref.current;
      if (!root) return;
      const at = document.activeElement;
      const lost = !at || at === document.body || at === document.documentElement || (at.matches(":disabled") && root.contains(at));
      if (!lost) return;
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== root) return;
      (root.querySelector<HTMLElement>(`.dialog-foot ${sel.split(", ").join(", .dialog-foot ")}`) ?? root.querySelector<HTMLElement>(sel))?.focus();
    };
    const mo = new MutationObserver(() => queueMicrotask(rescue));
    if (ref.current) mo.observe(ref.current, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
    return () => {
      mo.disconnect();
      document.removeEventListener("keydown", onKey);
      // A submit button that went disabled with the form ("Use invitation" after clearing the field): go to the form's field.
      const sibling = prev?.closest("form")?.querySelector<HTMLElement>("input:not([disabled]), textarea:not([disabled])") ?? null;
      (canFocus(prev) ? prev : canFocus(sibling) ? sibling : canFocus(outerOpener) ? outerOpener : null)?.focus();
    };
  }, [prev]);

  // Always over the whole window, so every dialog centers in the same area under the title bar.
  return createPortal(
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && closeRef.current()}>
      <div ref={ref} className={`dialog glass${wide ? " dialog-wide" : ""}${className ? ` ${className}` : ""}`} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h2 id={titleId} className="dialog-title">{title}</h2>
        <div className="dialog-body">{children}</div>
        <div className="dialog-foot">{footer}</div>
      </div>
    </div>,
    document.querySelector(".window") ?? document.body,
  );
}

export function Field({
  label, children, hint,
}: { label: string; children: ReactNode; hint?: string }) {
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <p className="field-hint">{hint}</p>}
    </div>
  );
}
