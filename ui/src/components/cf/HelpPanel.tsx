import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLauncher } from "../../hooks/useLauncher";
import { crashText } from "../../lib/crashText";
import { fixText } from "../../lib/fixText";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { CrashFinding, CrashFix, CrashReport, ServerInfo, TargetKind } from "../../lib/types";
import { Button, Dialog } from "../glass/Glass";
import { RamAdvice } from "./RamAdvice";

export interface HelpTarget {
  kind: TargetKind;
  id: string;
  name: string;
  /** For servers: allows offering a mod sync and applying memory. */
  server?: ServerInfo;
}

/** "Why did it close?" for one instance or server, plus the diagnostic zip. */
export function HelpPanel({ target, onLeave, onChanged }: { target: HelpTarget; onLeave: () => void; onChanged?: () => void }) {
  const { logs, instances, select, setView, accounts, launch, refreshInstances } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [report, setReport] = useState<CrashReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The log keeps growing while the game runs: read it when asked, not on every line.
  const lines = useRef<string[]>([]);
  lines.current = target.kind === "instance" ? logs.map((l) => l.line) : [];
  const [fixes, setFixes] = useState<CrashFix[]>([]);
  const [fixError, setFixError] = useState<string | null>(null);
  /** The fix waiting for a yes. */
  const [asking, setAsking] = useState<string | null>(null);
  const [fixing, setFixing] = useState(false);
  const turn = useRef(0);
  const fixingRef = useRef(false);
  const noteRef = useRef<HTMLParagraphElement>(null);
  const askRef = useRef<HTMLDivElement>(null);
  /** After a confirmation is cancelled, focus goes back to the button that opened it. */
  const [back, setBack] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);

  // The result and the question must be on screen, not below the fold.
  useEffect(() => {
    if (!note) return;
    noteRef.current?.scrollIntoView({ block: "nearest" });
    // A paragraph is not a control: hand the focus to the next useful button.
    panel.current?.querySelector<HTMLElement>("[data-analyze]")?.focus({ preventScroll: true });
  }, [note]);
  useEffect(() => {
    if (asking) {
      // Escape closes only the question. Listening in the capture phase puts it ahead of the dialog.
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        e.preventDefault();
        if (!fixingRef.current) { setAsking(null); setBack(asking); }
      };
      document.addEventListener("keydown", onKey, true);
      // After layout, centered: never under the sticky footer.
      const frame = requestAnimationFrame(() => askRef.current?.scrollIntoView({ block: "center" }));
      return () => { document.removeEventListener("keydown", onKey, true); cancelAnimationFrame(frame); };
    }
    if (back) {
      panel.current?.querySelector<HTMLElement>(`[data-fix="${back}"]`)?.focus();
      setBack(null);
    }
  }, [asking, back]);

  const analyze = useCallback(() => {
    const mine = ++turn.current;
    setReport(null);
    setErr(null);
    setFixes([]);
    setFixError(null);
    setAsking(null);
    ipc.diagnose(target.kind, target.id, lines.current).then(setReport, (e) => setErr(toAppError(e).message));
    ipc.diagnoseFixes(target.kind, target.id, lines.current).then(
      (f) => mine === turn.current && setFixes(f),
      (e) => mine === turn.current && setFixError(toAppError(e).message),
    );
  }, [target.kind, target.id]);
  useEffect(analyze, [analyze]);

  const server = target.server;
  const linked = !!server && instances.some((i) => i.id === server.sourceInstanceId);
  const ramMb = server ? server.ramMb : instances.find((i) => i.id === target.id)?.ramMb ?? 0;

  const run = async (f: () => Promise<string | null>) => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    setNote(null);
    try {
      setNote(await f());
    } catch (e) {
      setErr(toAppError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const action = (f: CrashFinding) => {
    const mods = ["missing_dependency", "duplicate_mods", "incompatible_mods", "missing_channel", "client_only_on_server", "corrupt_file"].includes(f.cause);
    if (f.cause === "out_of_memory" || f.cause === "memory_too_high") {
      return <RamAdvice kind={target.kind} id={target.id} currentMb={ramMb} onApplied={onChanged} />;
    }
    if (f.cause === "wrong_java" && target.kind === "instance") {
      return <Button onClick={() => { onLeave(); setView("settings"); }}>{t("Open Settings", "Abrir Ajustes")}</Button>;
    }
    if (mods && target.kind === "instance") {
      return <Button onClick={() => { onLeave(); select(target.id); setView("mods"); }}>{t("Open Mods", "Abrir Mods")}</Button>;
    }
    if (mods && server && linked) {
      return (
        <Button
          disabled={server.status !== "stopped"}
          aria-disabled={busy || undefined}
          title={server.status !== "stopped" ? t("Stop the server first", "Primero detené el servidor") : undefined}
          onClick={() => void run(async () => {
            const r = await ipc.serverSyncMods(server.id, null);
            onChanged?.();
            return t(
              `Synced: ${r.added.length} added, ${r.updated.length} updated, ${r.removed.length} removed.`,
              `Sincronizado: ${r.added.length} agregados, ${r.updated.length} actualizados, ${r.removed.length} quitados.`,
            );
          })}
        >
          {t("Sync mods", "Sincronizar mods")}
        </Button>
      );
    }
    return null;
  };

  const running = server ? server.status !== "stopped" : launch.phase !== "idle" && launch.instanceId === target.id;

  const apply = async (fix: CrashFix) => {
    if (fixing) return;
    fixingRef.current = true;
    setFixing(true);
    setFixError(null);
    setNote(null);
    try {
      const done = await ipc.applyFix(target.kind, target.id, fix.id, lines.current);
      await refreshInstances().catch(() => undefined);
      onChanged?.();
      const changed = done.changed.length ? ` ${t("Files changed", "Archivos cambiados")}: ${done.changed.join(", ")}.` : "";
      analyze();
      setNote(`${t("Done. Start it again to check.", "Listo. Volvé a iniciarlo para comprobar.")}${changed}`);
    } catch (e) {
      setAsking(null);
      setFixError(toAppError(e).message);
    } finally {
      fixingRef.current = false;
      setFixing(false);
    }
  };

  const fixButtons = (f: CrashFinding) => fixes.filter((x) => x.cause === f.cause).map((x) => {
    const text = fixText(x.action, target.kind, linked);
    if (asking !== x.id) {
      return (
        <div key={x.id} className="fix">
          <Button variant="primary" data-fix={x.id} disabled={running || fixing} onClick={() => setAsking(x.id)}>{t("Fix", "Arreglar")}: {t(...text.title)}</Button>
          {running && <span className="field-hint">{server ? t("Stop the server first.", "Primero detené el servidor.") : t("Close the game first.", "Primero cerrá el juego.")}</span>}
        </div>
      );
    }
    return (
      <div
        key={x.id}
        ref={askRef}
        className="fix-ask"
        role="group"
        aria-label={t(...text.title)}
        onKeyDown={(e) => {
          // Escape closes only this question, not the whole dialog.
          if (e.key !== "Escape") return;
          e.stopPropagation();
          if (!fixing) { setAsking(null); setBack(x.id); }
        }}
      >
        <strong>{t(`${text.title[0]}?`, `¿${text.title[1]}?`)}</strong>
        <p>{t(...text.detail)}</p>
        <div className="inline-actions">
          <Button autoFocus disabled={fixing} onClick={() => { setAsking(null); setBack(x.id); }}>{t("Cancel", "Cancelar")}</Button>
          <Button variant="primary" disabled={fixing || running} onClick={() => void apply(x)}>{fixing ? t("Fixing", "Arreglando") : t("Apply fix", "Aplicar arreglo")}</Button>
        </div>
      </div>
    );
  });

  const exportZip = () => run(async () => {
    const safe = target.name.replace(/[^\w.-]+/g, "_") || "minecraft";
    const dest = await ipc.saveZip(`diagnostic-${safe}.zip`);
    if (!dest) return null;
    await ipc.diagExport(target.kind, target.id, lines.current, accounts.list, dest);
    return t(`Saved to ${dest}`, `Guardado en ${dest}`);
  });

  return (
    <div className="help" ref={panel}>
      {note && <p className="tools-note" role="status" tabIndex={-1} ref={noteRef}>{note}</p>}
      {!report && !err && <p className="muted" role="status">{t("Reading the logs", "Leyendo los registros")}</p>}
      {report && report.findings.map((f, i) => {
        const text = crashText(f, target.kind);
        return (
          <section key={f.cause} className="help-finding">
            <h3>{i === 0 ? t(...text.title) : `${t("Also", "Además")}: ${t(...text.title)}`}</h3>
            {f.mods.length > 0 && (
              <p className="help-mods">
                {f.mods.map((m) => <code key={m}>{m}</code>)}
                {f.requiredBy.length > 0 && <span>{t(`required by ${f.requiredBy.join(", ")}`, `lo pide ${f.requiredBy.join(", ")}`)}</span>}
              </p>
            )}
            <p>{t(...text.todo)}</p>
            {fixButtons(f)}
            {(f.cause === "out_of_memory" || f.cause === "memory_too_high") && fixes.some((x) => x.cause === f.cause) ? null : action(f)}
            {f.evidence.length > 0 && (
              <details>
                <summary>{t("Lines from the log", "Líneas del registro")}</summary>
                <pre>{f.evidence.join("\n")}</pre>
              </details>
            )}
          </section>
        );
      })}
      {report && report.findings.length === 0 && (
        <section className="help-finding">
          <h3>{report.sources.length === 0 && report.keyLines.length === 0 ? t("No logs yet", "Todavía no hay registros") : t("We did not recognize the problem", "No reconocimos el problema")}</h3>
          <p>
            {report.keyLines.length > 0
              ? t("These are the key lines. Export the diagnostic to share it with whoever helps you.", "Estas son las líneas clave. Exportá el diagnóstico para compartirlo con quien te ayude.")
              : t("Start it once and come back if it closes.", "Inicialo una vez y volvé si se cierra.")}
          </p>
          {report.keyLines.length > 0 && <pre>{report.keyLines.join("\n")}</pre>}
        </section>
      )}
      {err && <p className="form-err" role="alert">{err}</p>}
      {fixError && <p className="form-err" role="alert">{fixError}</p>}
      <div className="help-foot">
        <Button aria-disabled={busy || undefined} onClick={() => void exportZip()}>{t("Export diagnostic", "Exportar diagnóstico")}</Button>
        <Button data-analyze="" aria-disabled={(!report && !err) || undefined} onClick={() => { if (report || err) analyze(); }}>{t("Analyze again", "Analizar de nuevo")}</Button>
        <small>{t("Analyzed on this PC. The zip leaves out keys, accounts, IPs and your Windows user.", "Se analiza en esta PC. El zip no lleva claves, cuentas, IPs ni tu usuario de Windows.")}</small>
      </div>
    </div>
  );
}

export function HelpDialog({ target, onClose, onChanged }: { target: HelpTarget; onClose: () => void; onChanged?: () => void }) {
  const { language } = useLanguage();
  return createPortal(
    <Dialog
      wide
      title={tx(language, `Why did ${target.name} close?`, `¿Por qué se cerró ${target.name}?`)}
      onClose={onClose}
      footer={<Button onClick={onClose}>{tx(language, "Close", "Cerrar")}</Button>}
    >
      <HelpPanel target={target} onLeave={onClose} onChanged={onChanged} />
    </Dialog>,
    document.querySelector(".window") ?? document.body,
  );
}
