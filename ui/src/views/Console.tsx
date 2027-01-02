import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { HelpDialog } from "../components/cf/HelpPanel";
import { ReportDialog } from "../components/report/ReportDialog";
import { Button, Segmented } from "../components/glass/Glass";
import { CopyIcon, TrashIcon } from "../components/glass/Icons";
import { useLauncher } from "../hooks/useLauncher";
import { formatClock } from "../lib/format";
import { LOG_PAGE, logKey, windowLines } from "../lib/logWindow";
import type { GameLog, ReportScope } from "../lib/types";
import { useLanguage, tx } from "../lib/language";

type Filter = "all" | "warn" | "error";

/** One line. Lines are immutable, so a row only ever renders once. */
const LogRow = memo(function LogRow({ l }: { l: GameLog }) {
  return (
    <p className="log-line" data-level={l.level}>
      <time>{formatClock(l.ts)}</time>
      <span>{l.line}</span>
    </p>
  );
});

/** Fallback for webviews that block the async clipboard API. */
function legacyCopy(text: string): boolean {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;opacity:0;pointer-events:none";
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

export function ConsoleView() {
  const { logs, clearLogs, launch, selected, instances } = useLauncher();
  const [helping, setHelping] = useState(false);
  const [reporting, setReporting] = useState(false);
  // The instance that is running, or the one chosen on Play.
  const subject = launch.phase === "idle" ? selected : instances.find((i) => i.id === launch.instanceId) ?? selected;
  const subjectId = subject?.id ?? null;
  const reportScope = useMemo<ReportScope>(() => (subjectId ? { kind: "instance", id: subjectId } : { kind: "launcher" }), [subjectId]);
  const { language } = useLanguage();
  const [filter, setFilter] = useState<Filter>("all");
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);
  const [stick, setStick] = useState(true);
  const [limit, setLimit] = useState(LOG_PAGE);
  const box = useRef<HTMLDivElement>(null);

  const shown = useMemo(() => {
    if (filter === "all") return logs;
    if (filter === "warn") return logs.filter((l) => l.level === "warn" || l.level === "error");
    return logs.filter((l) => l.level === "error");
  }, [logs, filter]);

  // While the player reads further up (stick off) the top of the window stays on the same line: new batches grow the
  // window at the bottom instead of trimming rows above the view, which made the text jump.
  const frozen = useRef<{ top: object; limit: number } | null>(null);
  const { shown: drawn, hidden } = useMemo(() => {
    const base = windowLines(shown, limit);
    if (stick) {
      frozen.current = null;
      return base;
    }
    if (!frozen.current || frozen.current.limit !== limit) {
      const top = base.shown[0];
      frozen.current = top ? { top: top as object, limit } : null;
      return base;
    }
    const at = shown.indexOf(frozen.current.top as (typeof shown)[number]);
    if (at < 0) {
      frozen.current = null;
      return base;
    }
    return { shown: at === 0 ? shown : shown.slice(at), hidden: at };
  }, [shown, limit, stick]);

  // Showing older lines adds rows above the view: keep what the player was reading where it was.
  const grown = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && grown.current !== null) el.scrollTop += el.scrollHeight - grown.current;
    grown.current = null;
  }, [limit]);

  useEffect(() => {
    const el = box.current;
    if (el && stick) el.scrollTop = el.scrollHeight;
  }, [shown, stick]);

  const copy = async () => {
    const text = shown.map((l) => `[${formatClock(l.ts)}] ${l.line}`).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied("ok");
    } catch {
      setCopied(legacyCopy(text) ? "ok" : "fail");
    }
    window.setTimeout(() => setCopied(null), 2200);
  };

  return (
    <div className="page console-page">
      <header className="page-head">
        <div>
          <h1 className="page-title">{tx(language, "Console", "Consola")}</h1>
          <p className="page-sub">
            {launch.phase === "running" ? tx(language, "Streaming live", "Transmitiendo en vivo") : `${logs.length} ${logs.length === 1 ? tx(language, "line", "línea") : tx(language, "lines", "líneas")}`}
          </p>
        </div>
        <div className="page-actions">
          <Segmented<Filter>
            label={tx(language, "Log filter", "Filtro de registro")}
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: tx(language, "All", "Todo") },
              { value: "warn", label: tx(language, "Warn", "Avisos") },
              { value: "error", label: tx(language, "Error", "Errores") },
            ]}
          />
          <Button onClick={() => setHelping(true)} disabled={!subject}>{tx(language, "Diagnosis", "Diagnóstico")}</Button>
          <Button onClick={() => setReporting(true)}>{tx(language, "Send log", "Enviar registro")}</Button>
          <Button data-copy={copied ?? undefined} onClick={() => void copy()} disabled={shown.length === 0}>
            <CopyIcon width={16} height={16} /> <span role="status">{copied === "ok" ? tx(language, "Copied", "Copiado") : copied === "fail" ? tx(language, "Copy failed", "No se pudo copiar") : tx(language, "Copy", "Copiar")}</span>
          </Button>
          <Button onClick={clearLogs} disabled={logs.length === 0} aria-label={tx(language, "Clear log", "Borrar registro")} title={tx(language, "Clear log", "Borrar registro")}>
            <TrashIcon width={16} height={16} />
          </Button>
        </div>
      </header>
      {reporting && <ReportDialog scope={reportScope} onClose={() => setReporting(false)} />}
      {helping && subject && <HelpDialog target={{ kind: "instance", id: subject.id, name: subject.name }} onClose={() => setHelping(false)} />}

      <div
        ref={box}
        className="logbox"
        role="log"
        aria-live="off"
        tabIndex={0}
        aria-label={tx(language, "Game log", "Registro del juego")}
        onScroll={(e) => {
          const el = e.currentTarget;
          setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
        }}
      >
        {shown.length === 0 ? (
          <p className="log-empty">
            {logs.length === 0
              ? tx(language, "No output yet. Launch an instance and its log streams here.", "Todavía no hay registros. Iniciá una instancia para ver su actividad acá.")
              : filter === "warn" ? tx(language, "No warnings or errors in this session.", "No hay avisos ni errores en esta sesión.") : tx(language, "No errors in this session.", "No hay errores en esta sesión.")}
          </p>
        ) : (
          <>
            {hidden > 0 && (
              <button type="button" className="log-more" onClick={() => { grown.current = box.current?.scrollHeight ?? null; setLimit((n) => n + LOG_PAGE); }}>
                {tx(language, `Show ${Math.min(hidden, LOG_PAGE)} earlier lines (${hidden} hidden)`, `Ver ${Math.min(hidden, LOG_PAGE)} líneas anteriores (${hidden} ocultas)`)}
              </button>
            )}
            {drawn.map((l) => <LogRow key={logKey(l)} l={l} />)}
          </>
        )}
      </div>
    </div>
  );
}
