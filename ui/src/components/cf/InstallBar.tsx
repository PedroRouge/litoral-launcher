import { tx, useLanguage } from "../../lib/language";
import type { InstallProgress, InstallStage } from "../../lib/types";

const STAGE_LABEL: Record<InstallStage, [string, string]> = {
  pack: ["Downloading pack", "Descargando el modpack"],
  instance: ["Creating instance", "Creando la instancia"],
  mods: ["Installing mods", "Instalando mods"],
  overrides: ["Applying overrides", "Aplicando archivos del modpack"],
  update: ["Updating", "Actualizando"],
  export: ["Exporting", "Exportando"],
  import: ["Importing", "Importando"],
  java: ["Downloading Java", "Descargando Java"],
  server: ["Downloading server", "Descargando el servidor"],
  loader: ["Installing loader", "Instalando el loader"],
  configs: ["Copying configs", "Copiando configuración"],
  done: ["Finishing up", "Terminando"],
};

const STEPS: Array<{ id: "pack" | "mods" | "overrides"; label: [string, string] }> = [
  { id: "pack", label: STAGE_LABEL.pack },
  { id: "mods", label: ["Mods", "Mods"] },
  { id: "overrides", label: STAGE_LABEL.overrides },
];

/** The backend reports progress in English ("Downloading mods 3/10"); file names pass through untouched. */
const esMessage = (m: string) =>
  m.replace(/^Copying mods/, "Copiando mods").replace(/^Copying configs/, "Copiando configuración").replace(/^Downloading server/, "Descargando el servidor").replace(/^Downloading Java/, "Descargando Java").replace(/^Downloading loader/, "Descargando el loader").replace("Applying the new version", "Aplicando la versión nueva").replace("Backing up your worlds", "Guardando una copia de tus mundos").replace("Resolving mod files", "Buscando los archivos de los mods").replace("Applying pack files", "Aplicando archivos del modpack").replace(/^Installing Java/, "Instalando Java").replace(/^(Downloading|Verifying) (modpack|mods|pack files|files)/, (_, verb: string, what: string) =>
    `${verb === "Downloading" ? "Descargando" : "Verificando"} ${({ modpack: "modpack", mods: "mods", "pack files": "archivos del modpack", files: "archivos" } as Record<string, string>)[what]}`);

const ORDER: Record<InstallStage, number> = { pack: 0, instance: 0, mods: 1, overrides: 2, update: 1, export: 1, import: 1, java: 0, server: 0, loader: 0, configs: 2, done: 3 };

/** Global progress for a pack/mod install. The value is monotonic: the provider never lets it go back. */
export function InstallBar({ progress, steps = false, idleLabel }: { progress: InstallProgress | null; steps?: boolean; idleLabel?: string }) {
  const pct = Math.round((progress?.progress ?? 0) * 100);
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const label = progress ? t(...STAGE_LABEL[progress.stage]) : idleLabel ?? t("Starting", "Empezando");
  const message = progress?.message ? (language === "es" ? esMessage(progress.message) : progress.message) : t("Preparing", "Preparando");
  const at = progress ? ORDER[progress.stage] : -1;
  return (
    <div className="ibar" role="group" aria-label={t("Install progress", "Progreso de la instalación")}>
      <div className="ibar-top">
        <b>{label}</b>
        <span>{pct}%</span>
      </div>
      <div
        className="ibar-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <i style={{ width: `${pct}%` }} />
      </div>
      <p className="ibar-msg">{message}</p>
      <span className="sr-only" role="status">{label}</span>
      {steps && (
        <ol className="ibar-steps" aria-label={t("Install steps", "Pasos de la instalación")}>
          {STEPS.map((s, i) => (
            <li key={s.id} data-state={at > i ? "done" : at === i ? "now" : "next"} aria-current={at === i ? "step" : undefined}>
              {t(...s.label)}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
