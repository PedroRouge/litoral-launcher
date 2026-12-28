import { useState } from "react";
import { useOpenExternal } from "../../hooks/useOpenExternal";
import { ipc } from "../../lib/ipc";
import { LOADER_LABEL } from "../../lib/format";
import { tx, useLanguage } from "../../lib/language";
import { sharedError } from "../../lib/sharedText";
import type { SharedInvite } from "../../lib/types";
import { Button } from "../glass/Glass";
import { TransferStatus } from "./SharedProgress";

export function SharedInviteCard({ invite, mine }: { invite: SharedInvite; mine: boolean }) {
  const { language } = useLanguage();
  const openLink = useOpenExternal();
  const t = (en: string, es: string) => tx(language, en, es);
  const [eula, setEula] = useState(false);
  const [phase, setPhase] = useState<"idle" | "busy" | "done" | "err">("idle");
  const [message, setMessage] = useState("");

  if (!invite.name) {
    return <div className="chat-inst"><span>{t("This server is no longer shared.", "Este servidor ya no se comparte.")}</span></div>;
  }
  const join = async () => {
    setPhase("busy");
    try {
      const out = await ipc.sharedJoin(invite.id, eula);
      setMessage(out.pending
        ? `${t("Added to Servers, but the files did not arrive:", "Se agregó a Servidores, pero los archivos no llegaron:")} ${sharedError(language, out.pending).message}`
        : t("Added. You will find it in Servers.", "Listo. Lo encontrás en Servidores.") + (out.received.manualMods.length ? ` ${t("Download by hand:", "Descargá a mano:")} ${out.received.manualMods.join(", ")}.` : ""));
      setPhase("done");
    } catch (e) {
      setMessage(sharedError(language, e).message);
      setPhase("err");
    }
  };
  return (
    <div className="chat-inst">
      <strong>{invite.name}</strong>
      <span>
        {t("Shared server", "Servidor compartido")}, Minecraft {invite.mcVersion} {invite.loader ? LOADER_LABEL[invite.loader] : ""}
        {invite.size > 0 && `, ${(invite.size / 1_048_576).toFixed(0)} MB`}
      </span>
      {!mine && phase !== "done" && (
        <>
          <label className="check-row">
            <input type="checkbox" checked={eula} disabled={phase === "busy"} onChange={(e) => setEula(e.target.checked)} />
            <span>
              {t("I accept the ", "Acepto el ")}
              <button type="button" className="link" onClick={() => void openLink("https://aka.ms/MinecraftEULA")}>Minecraft EULA</button>
              {t(" and trust who sent it: its mods run on my PC.", " y confío en quien lo envía: sus mods se ejecutan en mi PC.")}
            </span>
          </label>
          <Button variant="primary" disabled={!eula || phase === "busy"} onClick={() => void join()}>
            {phase === "busy" ? t("Downloading", "Descargando") : phase === "err" ? t("Try again", "Reintentar") : t("Add to my servers", "Agregar a mis servidores")}
          </Button>
        </>
      )}
      {phase === "busy" && <TransferStatus id={invite.id} fallback={t("Preparing", "Preparando")} />}
      {phase === "done" && <span role="status">{message}</span>}
      {phase === "err" && <span className="form-err" role="alert">{message}</span>}
    </div>
  );
}
