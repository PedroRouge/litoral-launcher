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
  rust: ["Downloading the Rust client", "Descargando el cliente Rust"],
  done: ["Finishing up", "Terminando"],
};

const STEPS: Array<{ id: "pack" | "mods" | "overrides"; label: [string, string] }> = [
  { id: "pack", label: STAGE_LABEL.pack },
  { id: "mods", label: ["Mods", "Mods"] },
  { id: "overrides", label: STAGE_LABEL.overrides },
];

/** The backend reports progress in English ("Copying files 3/10"); numbers and file names pass through untouched. */
const WHAT: Record<string, string> = { modpack: "modpack", mods: "mods", "pack files": "archivos del modpack", files: "archivos", configs: "configuración", worlds: "mundos" };
const ES_RULES: Array<[RegExp, (...m: string[]) => string]> = [
  [/^Downloading (?:the )?(?:modpack|pack)\b/, () => "Descargando el modpack"],
  [/^Applying (?:the )?(?:overrides|pack files)\b/, () => "Aplicando los archivos del modpack"],
  [/^Resolving (?:dependencies|mod files)\b/, () => "Buscando los archivos de los mods"],
  [/^Creating (?:the )?instance\b/, () => "Creando la instancia"],
  [/^Done\b/, () => "Listo"],
  [/^Copying (files|mods|configs|worlds)\b/, (_, w) => `Copiando ${WHAT[w]}`],
  [/^Downloading (modpack|mods|pack files|files)\b/, (_, w) => `Descargando ${WHAT[w]}`],
  [/^Verifying (modpack|mods|pack files|files)\b/, (_, w) => `Verificando ${WHAT[w]}`],
  [/^Installing (modpack|mods|files)\b/, (_, w) => `Instalando ${WHAT[w]}`],
  [/^Downloading server\b/, () => "Descargando el servidor"],
  [/^Downloading Java\b/, () => "Descargando Java"],
  [/^Installing Java\b/, () => "Instalando Java"],
  [/^Downloading loader\b/, () => "Descargando el loader"],
  [/^Downloading Quilt installer\b/, () => "Descargando el instalador de Quilt"],
  [/^Downloading (.+?) installer\b/, (_, l) => `Descargando el instalador de ${l}`],
  [/^Installing (.+?) ((?:\S+) )?\(this can take a few minutes\)/, (_, l, v) => `Instalando ${l} ${v ?? ""}(puede tardar unos minutos)`],
  [/^Applying the new version\b/, () => "Aplicando la versión nueva"],
  [/^Backing up your worlds\b/, () => "Guardando una copia de tus mundos"],
  [/^Instance imported\b/, () => "Instancia importada"],
  [/^Instance created\b/, () => "Instancia creada"],
  [/^Finishing up\b/, () => "Terminando"],
  [/^Preparing\b/, () => "Preparando"],
];
const esMessage = (m: string) => {
  for (const [re, f] of ES_RULES) {
    const x = re.exec(m);
    if (x) return f(...x) + m.slice(x[0].length);
  }
  return m;
};

const ORDER: Record<InstallStage, number> = { pack: 0, instance: 0, mods: 1, overrides: 2, update: 1, export: 1, import: 1, java: 0, server: 0, loader: 0, configs: 2, rust: 0, done: 3 };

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
