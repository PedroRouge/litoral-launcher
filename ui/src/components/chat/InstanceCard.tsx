import { useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { ipc, isCancelled, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { RecipeInstall, SharedInstance } from "../../lib/types";
import { Button } from "../glass/Glass";

export function InstanceCard({ recipe, mine }: { recipe: SharedInstance; mine: boolean }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { refreshInstances, runInstall, queued } = useLauncher();
  const [phase, setPhase] = useState<"idle" | "busy" | "done" | "err">("idle");
  const [out, setOut] = useState<RecipeInstall | null>(null);
  const [err, setErr] = useState("");
  const go = async () => {
    setPhase("busy");
    try {
      setOut(await runInstall(recipe.name, true, null, () => ipc.shareInstall(recipe)));
      await refreshInstances().catch(() => undefined);
      setPhase("done");
    } catch (e) {
      if (isCancelled(e)) return setPhase("idle");
      setErr(toAppError(e).message);
      setPhase("err");
    }
  };
  return (
    <div className="chat-inst">
      <strong>{recipe.name}</strong>
      <span>Minecraft {recipe.mcVersion} · {recipe.loader} · {recipe.mods.length} {t("files", "archivos")}</span>
      {!mine && phase !== "done" && (
        <Button variant="primary" disabled={phase === "busy"} onClick={() => void go()}>
          {phase === "busy" ? queued.some((q) => q.title === recipe.name) ? t("Queued", "En cola") : t("Installing…", "Instalando…") : phase === "err" ? t("Try again", "Reintentar") : t("Install this instance", "Instalar esta instancia")}
        </Button>
      )}
      {phase === "done" && out && (
        <span role="status">
          {t(`Installed ${out.installed} of ${recipe.mods.length}.`, `Se instalaron ${out.installed} de ${recipe.mods.length}.`)}
          {out.failed.length > 0 && ` ${t("Failed:", "Fallaron:")} ${out.failed.slice(0, 3).join("; ")}`}
        </span>
      )}
      {phase === "err" && <span className="form-err" role="alert">{err}</span>}
    </div>
  );
}
