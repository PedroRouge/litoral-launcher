import { useLayoutEffect, useRef } from "react";

/**
 * Shared behaviour for an inline confirmation ("Delete…" turns into "Cancel / Delete" in place):
 *  - Escape cancels only the confirmation (never the dialog that contains it);
 *  - the focus goes to "Cancel" when it opens;
 *  - when it closes, the focus returns to the button that opened it.
 * The trigger is replaced in the DOM while the confirmation is open, so it is remembered by
 * label and position (nth row) instead of by element.
 */
const ROW = "li, tr, .srv, .imod, .shared-row, .dl-controls";
type Trigger = { label: string; row: number; inDialog: boolean; at: number };
let last: Trigger | null = null;

const scopeOf = (el: Element | null) => el?.closest<HTMLElement>('[role="dialog"]') ?? document.body;
const labelOf = (el: Element) => (el.getAttribute("aria-label") ?? el.textContent ?? "").trim();

if (typeof document !== "undefined") {
  document.addEventListener("click", (e) => {
    const el = (e.target as Element | null)?.closest<HTMLElement>("button, [role=\"button\"]");
    if (!el) return;
    const scope = scopeOf(el);
    const row = el.closest(ROW);
    last = {
      label: labelOf(el),
      row: row ? Array.from(scope.querySelectorAll(ROW)).indexOf(row) : -1,
      inDialog: scope !== document.body,
      at: performance.now(),
    };
  }, true);
}

const find = (t: Trigger): HTMLElement | null => {
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"]');
  const scope = t.inDialog ? dialogs[dialogs.length - 1] ?? document.body : document.body;
  const rows = t.row >= 0 ? scope.querySelectorAll(ROW)[t.row] : null;
  const root = rows ?? scope;
  return Array.from(root.querySelectorAll<HTMLElement>("button:not([disabled]), [role=\"button\"]")).find((b) => labelOf(b) === t.label) ?? null;
};

const isCancel = (b: HTMLElement) => /^(cancel|cancelar|no)$/i.test(labelOf(b));

/** Call with `active = true` while the confirmation is shown, and the function that dismisses it. */
export function useInlineConfirm(active: boolean, cancel: () => void) {
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;
  const trigger = useRef<Trigger | null>(null);
  const was = useRef(false);

  useLayoutEffect(() => {
    if (active && !was.current) {
      was.current = true;
      trigger.current = last && performance.now() - last.at < 1500 ? last : null;
      // "Cancel" next to the trigger's row first; any visible one otherwise.
      const t = trigger.current;
      const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"]');
      const scope = t?.inDialog ? dialogs[dialogs.length - 1] ?? document.body : document.body;
      const row = t && t.row >= 0 ? scope.querySelectorAll(ROW)[t.row] : null;
      const pool = [row, scope].filter(Boolean) as ParentNode[];
      for (const p of pool) {
        const b = Array.from(p.querySelectorAll<HTMLElement>("button:not([disabled])")).find(isCancel);
        if (b) { b.focus(); break; }
      }
    } else if (!active && was.current) {
      was.current = false;
      // React reuses the buttons of the row, so the focus may still be on a (relabelled) button: go back regardless.
      const t = trigger.current;
      trigger.current = null;
      if (t) find(t)?.focus();
    }
  }, [active]);

  useLayoutEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      e.preventDefault();
      cancelRef.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [active]);
}
