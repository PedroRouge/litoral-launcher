import { useEffect, useMemo, useRef, useState } from "react";
import type { ReportScope } from "../../lib/types";
import type { CSSProperties } from "react";
import { HelpDialog } from "../cf/HelpPanel";
import { useLauncher } from "../../hooks/useLauncher";
import { LOADER_LABEL } from "../../lib/format";
import { ipc, toAppError } from "../../lib/ipc";
import { codeText, exitCommand } from "../../lib/errorText";
import { copyText } from "../../lib/clipboard";
import { ReportDialog } from "../report/ReportDialog";
import { FIX_LABEL, VCREDIST_URL, distroHelpUrl, isRust, vulkanHelpUrl, rustJobTitle, needsLitoralAccount, openAccountMenu, rustExitAdvice } from "../../lib/rust";
import { RustReinstall } from "../instances/RustReinstall";
import { Button } from "./Glass";
import { DownloadControls, DownloadStatus } from "./DownloadStatus";
import { ArrowRight, PlayIcon } from "./Icons";
import { useLanguage, tx } from "../../lib/language";

export function PlayButton({ instanceId }: { instanceId: string }) {
  const { launch, play, kill, job, queued, launchError, setView, instances, litoral, useLitoral, chooseLitoral, notify } = useLauncher();
  const { language } = useLanguage();
  const staleAccount = needsLitoralAccount(launchError?.code) && useLitoral;
  const failed = launch.phase === "idle" && launchError?.instanceId === instanceId && !staleAccount ? launchError : null;
  const mine = launch.phase !== "idle" && launch.instanceId === instanceId;
  const busyElsewhere = launch.phase !== "idle" && !mine;
  const phase = launch.phase;
  const pct = launch.phase === "idle" ? 0 : Math.round(launch.progress * 100);
  const [helping, setHelping] = useState(false);
  const [reporting, setReporting] = useState<{ reason?: string; exitCode?: number } | null>(null);
  const reportScope = useMemo<ReportScope>(() => ({ kind: "instance", id: instanceId }), [instanceId]);
  const [cmdCopied, setCmdCopied] = useState(false);
  const inst = instances.find((i) => i.id === instanceId);
  const name = inst?.name ?? "";
  // A Rust instance plays only with the Litoral account in use: the Play screen says so and offers the way out.
  const rustNoAccount = !!inst && isRust(inst) && !useLitoral;
  const advice = rustExitAdvice(failed?.code, undefined, failed?.detail);
  // One convention in every Rust error: the main recovery first (button), secondary links after, the Console last.
  const primaryRetry = advice?.fixes[0] === "retry";
  // The Rust client is being downloaded or reinstalled: playing now would race with it.
  const clientTitle = rustJobTitle(language === "es");
  const clientBusy = !!inst && isRust(inst) && (job?.title === clientTitle || queued.some((q) => q.title === clientTitle));
  const clientRunning = clientBusy && job?.title === clientTitle;
  // While the client downloads (install, reinstall, paused, confirming a cancel) the old error is gone: only the progress shows.
  const busyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!clientRunning) return;
    const a = document.activeElement;
    if (!a || a === document.body) busyRef.current?.querySelector<HTMLButtonElement>(".dl-controls button")?.focus();
  }, [clientRunning]);

  let label = tx(language, "PLAY", "JUGAR");
  let status = tx(language, "Ready to launch", "Listo para iniciar");
  // Forge/NeoForge first run: show what the installer is doing, one truncated line.
  let detail = "";
  let tone: "ready" | "busy" | "run" = "ready";
  // Rust errors keep only the reason code: the text is translated at render so a language change updates it.
  const command = failed ? exitCommand(failed.code, failed.detail) : "";
  const failedText = failed ? ((failed.code && codeText(failed.code, failed.detail ?? "", language === "es")) || failed.message) : "";
  if (failed) { status = failedText; tone = "ready"; }
  if (busyElsewhere) status = tx(language, "Another instance is running", "Hay otra instancia en ejecución");
  else if (mine && phase === "verifying") { label = tx(language, "VERIFYING", "VERIFICANDO"); status = messageText(language, launch.message); tone = "busy"; }
  else if (mine && phase === "downloading") {
    label = `${pct}%`;
    tone = "busy";
    if (launch.stage === "loader") {
      const loader = instances.find((i) => i.id === instanceId)?.loader;
      status = tx(language, `Installing ${loader ? LOADER_LABEL[loader] : "loader"}\u2026`, `Instalando ${loader ? LOADER_LABEL[loader] : "cargador"}\u2026`);
      detail = messageText(language, launch.message);
    } else {
      status = messageText(language, launch.message);
    }
  }
  else if (mine && phase === "launching") { label = tx(language, "STARTING", "INICIANDO"); status = messageText(language, launch.message); tone = "busy"; }
  else if (mine && phase === "running") { label = tx(language, "STOP", "DETENER"); status = tx(language, "Running", "En ejecución"); tone = "run"; }

  const onClick = () => {
    if (tone === "run") void kill();
    else if (tone === "ready" && !busyElsewhere && !clientBusy) void play(instanceId);
  };
  const openUrl = (url: string) => ipc.openExternal(url).catch((e) => notify(toAppError(e).message, "err"));

  return (
    <div className="play">
      <button
        type="button"
        className="play-btn"
        data-tone={tone}
        disabled={busyElsewhere || tone === "busy" || clientBusy}
        aria-busy={tone === "busy"}
        onClick={onClick}
        style={{ "--p": `${pct}%` } as CSSProperties}
      >
        <span className="play-fill" aria-hidden="true" />
        {tone === "run" ? (
          <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor" /></svg>
        ) : (
          <PlayIcon width={20} height={20} className="play-ico" />
        )}
        <span className="play-label">{label}</span>
      </button>
      {clientBusy ? (
        <div ref={busyRef} className="play-fail play-busy">
          {clientRunning ? (
            <>
              <DownloadStatus />
              <DownloadControls />
            </>
          ) : (
            <p className="play-status" data-tone="busy" role="status"><i /> <span>{tx(language, "Waiting for the other download to finish\u2026", "Esperando a que termine la otra descarga\u2026")}</span></p>
          )}
        </div>
      ) : rustNoAccount && tone === "ready" && !busyElsewhere && !advice ? (
        <div className="play-fail" role="alert">
          <p className="play-status play-status-err" data-tone="err">
            <i /> <span className="clamp2">{tx(language, "Rust instances play only with a Litoral account.", "Las instancias Rust se juegan solo con una cuenta Litoral.")}</span>
          </p>
          <div className="play-fail-links">
            {litoral ? (
              <button type="button" className="link link-err" onClick={() => chooseLitoral(true)}>{tx(language, "Use my Litoral account", "Usar mi cuenta Litoral")}</button>
            ) : (
              <button type="button" className="link link-err" onClick={openAccountMenu}>{tx(language, "Sign in with Litoral", "Iniciar sesión con Litoral")}</button>
            )}
          </div>
        </div>
      ) : failed && advice ? (
        <div className="play-fail" role="alert" >
          <p className="play-status play-status-err" data-tone="err">
            <i /> <span className="clamp3" title={status}>{firstSentence(status)}</span>
          </p>
          {command && (
            <button
              type="button"
              className="play-cmd mono"
              title={command}
              aria-label={tx(language, `Copy the command: ${command}`, `Copiar el comando: ${command}`)}
              onClick={() => void copyText(command).then((ok) => { setCmdCopied(ok); window.setTimeout(() => setCmdCopied(false), 2000); })}
            >
              <code>{command}</code>
              <span aria-live="polite">{cmdCopied ? tx(language, "Copied", "Copiado") : tx(language, "Copy", "Copiar")}</span>
            </button>
          )}
          {advice.fixes.includes("reinstall") && !command && inst?.rustClient && (
            <RustReinstall client={inst.rustClient} primary className="play-reinstall" />
          )}
          {primaryRetry && (
            <div className="play-reinstall"><div className="rt-actions"><Button variant="primary" disabled={clientBusy} onClick={() => void play(instanceId)}>{tx(language, FIX_LABEL.retry[0], FIX_LABEL.retry[1])}</Button></div></div>
          )}
          <div className="play-fail-links">
            {advice.fixes.filter((f) => f !== "reinstall" && !(primaryRetry && f === "retry")).map((f) => f === "log" ? (
              <button key={f} type="button" className="link link-err" onClick={() => setView("console")}>{tx(language, FIX_LABEL.log[0], FIX_LABEL.log[1])} <ArrowRight /></button>
            ) : f === "report" ? (
              <button key={f} type="button" className="link link-err" onClick={() => setReporting({ reason: failed.code ?? undefined, exitCode: failed.exitCode })}>{tx(language, FIX_LABEL.report[0], FIX_LABEL.report[1])}</button>
            ) : f === "vcredist" || f === "vulkan" || f === "distro-help" ? (
              <button key={f} type="button" className="link link-err" onClick={() => openUrl(f === "vcredist" ? VCREDIST_URL : f === "vulkan" ? vulkanHelpUrl() : distroHelpUrl(failed.code, failed.detail))}>{tx(language, FIX_LABEL[f][0], FIX_LABEL[f][1])}</button>
            ) : (
              <button key={f} type="button" className="link link-err" onClick={() => void play(instanceId)}>{tx(language, FIX_LABEL.retry[0], FIX_LABEL.retry[1])}</button>
            ))}
          </div>
        </div>
      ) : failed ? (
        <div className="play-fail" role="alert">
          <p className="play-status play-status-err" data-tone="err">
            <i /> <span className="clamp2" title={status}>{status}</span>
          </p>
          <div className="play-fail-links">
            <button type="button" className="link link-err" onClick={() => setHelping(true)}>
              {tx(language, "Why?", "¿Por qué?")}
            </button>
            <button type="button" className="link link-err" onClick={() => setView("console")}>
              {tx(language, "View console", "Ver consola")} <ArrowRight />
            </button>
          </div>
        </div>
      ) : (
        <p className="play-status" data-tone={clientBusy ? "busy" : tone} role="status" title={detail ? `${status} ${detail}` : undefined}>
          <i />
          <span className="play-status-text">
            {status}
            {detail && <span className="play-status-detail" aria-hidden="true"> {detail}</span>}
          </span>
        </p>
      )}
      {reporting && <ReportDialog scope={reportScope} reason={reporting.reason} exitCode={reporting.exitCode} onClose={() => setReporting(null)} />}
      {helping && <HelpDialog target={{ kind: "instance", id: instanceId, name }} onClose={() => setHelping(false)} />}
    </div>
  );
}

/** The reason, without the advice that follows it: the buttons below already say what to do. */
function firstSentence(text: string): string {
  const m = /^(.+?[.!?])\s+\S/.exec(text.trim());
  return m ? m[1]! : text;
}

function messageText(language: "en" | "es", message: string): string {
  if (language === "en") return message;
  const rust: Record<string, string> = {
    "Signing in": "Iniciando sesión",
    "Verifying the Rust client": "Verificando el cliente Rust",
    "Downloading the Rust client": "Descargando el cliente Rust",
    "Unpacking the Rust client": "Descomprimiendo el cliente Rust",
    "Rust client ready": "Cliente Rust listo",
    "Starting the Rust client": "Iniciando el cliente Rust",
  };
  if (rust[message]) return rust[message];
  if (message.startsWith("First start:")) return "Primer inicio: el cliente baja los recursos del juego de Mojang. Puede tardar unos minutos.";
  if (message === "Verifying files") return "Verificando archivos";
  if (message === "Starting Java") return "Iniciando Java";
  if (message === "Verifying libraries") return "Verificando bibliotecas";
  if (message.startsWith("Downloading assets")) return `Descargando recursos${message.slice("Downloading assets".length)}`;
  if (message.startsWith("Downloading libraries")) return `Descargando bibliotecas${message.slice("Downloading libraries".length)}`;
  if (message.startsWith("Verifying ")) return `Verificando ${message.slice("Verifying ".length)}`;
  if (message.startsWith("Downloading ")) return `Descargando ${message.slice("Downloading ".length)}`;
  return message;
}
