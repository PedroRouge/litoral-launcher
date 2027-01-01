import { useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { ExportSummary, Instance } from "../../lib/types";
import { Button, Dialog } from "../glass/Glass";
import { CheckIcon } from "../glass/Icons";
import { InstallBar } from "./InstallBar";

/** Exports an instance to one .litoralpack file; worlds and personal data are opt-in. */
export function ExportInstanceDialog({ inst, onClose }: { inst: Instance; onClose: () => void }) {
  const { install, resetInstall, gameBusy, job } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [worlds, setWorlds] = useState(false);
  const [personal, setPersonal] = useState(false);
  const [phase, setPhase] = useState<"form" | "working" | "done">("form");
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<ExportSummary | null>(null);
  const running = gameBusy(inst.id);

  const run = async () => {
    setErr(null);
    const safe = inst.name.replace(/[^\w.-]+/g, "_") || "instance";
    resetInstall();
    setPhase("working");
    try {
      // The system "save as" dialog opens inside the command; null means the player cancelled it.
      const summary = await ipc.exportInstance(inst.id, `${safe}.litoralpack`, worlds, personal);
      if (!summary) {
        setPhase("form");
        return;
      }
      setResult(summary);
      setPhase("done");
    } catch (e) {
      setErr(toAppError(e).message);
      setPhase("form");
    }
  };

  return (
    <Dialog
      title={t("Export instance", "Exportar instancia")}
      onClose={phase === "working" ? () => undefined : onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={phase === "working"}>{phase === "done" ? t("Close", "Cerrar") : t("Cancel", "Cancelar")}</Button>
          {phase !== "done" && (
            <Button variant="primary" disabled={phase === "working" || running || !!job} onClick={() => void run()}>
              {phase === "working" ? t("Exporting", "Exportando") : t("Choose file and export", "Elegir archivo y exportar")}
            </Button>
          )}
        </>
      }
    >
      {phase !== "done" && (
        <div className="form">
          <p className="dialog-text">
            {t(
              "Creates one file with the mods, configs and settings of this instance that another Litoral Launcher can import. Every file is verified with a hash when imported.",
              "Crea un solo archivo con los mods, configuraciones y ajustes de esta instancia, que otro Litoral Launcher puede importar. Cada archivo se verifica con un hash al importar.",
            )}
          </p>
          <label className="check-row">
            <input type="checkbox" checked={worlds} disabled={phase === "working"} onChange={(e) => setWorlds(e.target.checked)} />
            <span>{t("Include worlds (can be very large)", "Incluir mundos (pueden ser muy pesados)")}</span>
          </label>
          <label className="check-row">
            <input type="checkbox" checked={personal} disabled={phase === "working"} onChange={(e) => setPersonal(e.target.checked)} />
            <span>{t("Include personal data (options, server list, screenshots, map data)", "Incluir datos personales (opciones, lista de servidores, capturas, mapas)")}</span>
          </label>
          {running && <p className="form-err" role="alert">{t("Stop the game before exporting.", "Cerrá el juego antes de exportar.")}</p>}
          {err && <p className="form-err" role="alert">{err}</p>}
        </div>
      )}
      {phase === "working" && <InstallBar progress={install} idleLabel={t("Exporting", "Exportando")} />}
      {phase === "done" && result && (
        <div className="notice notice-ok" role="status">
          <CheckIcon width={16} height={16} />
          <p>
            {t(`Exported ${result.files} files to`, `Se exportaron ${result.files} archivos a`)} <code title={result.path}>{result.path}</code>
          </p>
        </div>
      )}
    </Dialog>
  );
}
