import { useState } from "react";
import type { CSSProperties } from "react";
import { HelpDialog } from "../cf/HelpPanel";
import { useLauncher } from "../../hooks/useLauncher";
import { LOADER_LABEL } from "../../lib/format";
import { ArrowRight, PlayIcon } from "./Icons";
import { useLanguage, tx } from "../../lib/language";

export function PlayButton({ instanceId }: { instanceId: string }) {
  const { launch, play, kill, launchError, setView, instances } = useLauncher();
  const { language } = useLanguage();
  const failed = launch.phase === "idle" && launchError?.instanceId === instanceId ? launchError : null;
  const mine = launch.phase !== "idle" && launch.instanceId === instanceId;
  const busyElsewhere = launch.phase !== "idle" && !mine;
  const phase = launch.phase;
  const pct = launch.phase === "idle" ? 0 : Math.round(launch.progress * 100);
  const [helping, setHelping] = useState(false);
  const name = instances.find((i) => i.id === instanceId)?.name ?? "";

  let label = tx(language, "PLAY", "JUGAR");
  let status = tx(language, "Ready to launch", "Listo para iniciar");
  // Forge/NeoForge first run: show what the installer is doing, one truncated line.
  let detail = "";
  let tone: "ready" | "busy" | "run" = "ready";
  if (failed) { status = failed.message; tone = "ready"; }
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
    else if (tone === "ready" && !busyElsewhere) void play(instanceId);
  };

  return (
    <div className="play">
      <button
        type="button"
        className="play-btn"
        data-tone={tone}
        disabled={busyElsewhere || tone === "busy"}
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
      {failed ? (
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
        <p className="play-status" data-tone={tone} role="status" title={detail ? `${status} ${detail}` : undefined}>
          <i />
          <span className="play-status-text">
            {status}
            {detail && <span className="play-status-detail" aria-hidden="true"> {detail}</span>}
          </span>
        </p>
      )}
      {helping && <HelpDialog target={{ kind: "instance", id: instanceId, name }} onClose={() => setHelping(false)} />}
    </div>
  );
}

function messageText(language: "en" | "es", message: string): string {
  if (language === "en") return message;
  if (message === "Verifying files") return "Verificando archivos";
  if (message === "Starting Java") return "Iniciando Java";
  if (message.startsWith("Verifying ")) return `Verificando ${message.slice("Verifying ".length)}`;
  if (message.startsWith("Downloading ")) return `Descargando ${message.slice("Downloading ".length)}`;
  return message;
}
