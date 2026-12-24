import { useCallback, useEffect, useRef, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { findSkin } from "../../lib/friendSkin";
import { ipc, isCancelled, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { JoinCheck, JoinPrepared } from "../../lib/types";
import { Button, Dialog } from "../glass/Glass";
import { SkinHead } from "../glass/Sidebar";
import { BlockedDialog } from "./BlockedDialog";

type Step =
  | { at: "checking" }
  | { at: "plan"; check: JoinCheck }
  | { at: "preparing" }
  | { at: "pending"; done: JoinPrepared }
  | { at: "launching" }
  | { at: "failed"; code: string | null; message: string };

/** Why joining stopped, and what the player can do about it. */
function explain(t: (en: string, es: string) => string, friend: string, code: string | null, fallback: string): string {
  switch (code) {
    case "not_hosting": return t(`${friend} is no longer hosting. Ask them to share the world or server again.`, `${friend} ya no está alojando. Pedile que vuelva a compartir el mundo o el servidor.`);
    case "join_incompatible": return t(`This launcher cannot set up what ${friend} is running. Both of you should update it.`, `Este launcher no puede preparar lo que usa ${friend}. Conviene que los dos lo actualicen.`);
    case "auth_server": return t("Could not reach the server. Check your connection and try again.", "No se pudo contactar el servidor. Revisá tu conexión y probá de nuevo.");
    case "auth_session_expired": return t("Your session expired. Sign out and sign in again.", "Tu sesión venció. Cerrá sesión y volvé a entrar.");
    case "not_friends": return t("You are no longer friends with that player.", "Ya no sos amigo de ese jugador.");
    default: return fallback;
  }
}

function Names({ title, names }: { title: string; names: string[] }) {
  if (names.length === 0) return null;
  return (
    <>
      <h3 className="join-head">{title}</h3>
      <ul className="join-list">{names.map((n, i) => <li key={`${n}-${i}`} title={n}>{n}</li>)}</ul>
    </>
  );
}

export function JoinDialog({ friend, onClose }: { friend: string; onClose: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { friends, instances, play, launch, runInstall, addPending, pending, install } = useLauncher();
  const [step, setStep] = useState<Step>({ at: "checking" });
  const [byHand, setByHand] = useState<string | null>(null);
  // A closed dialog must not open the game by itself when its download ends.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);

  const fail = useCallback((e: unknown) => {
    const a = toAppError(e);
    setStep({ at: "failed", code: a.code, message: a.message });
  }, []);

  const check = useCallback(() => {
    setStep({ at: "checking" });
    ipc.friendJoinCheck(friend).then(
      (c) => open.current && setStep(c.supported ? { at: "plan", check: c } : { at: "failed", code: "join_incompatible", message: "" }),
      (e) => open.current && fail(e),
    );
  }, [friend, fail]);
  useEffect(check, [check]);

  /** Asks for the address again: the tunnel may have moved, or closed, while files downloaded. */
  const enter = async (instanceId: string) => {
    setStep({ at: "launching" });
    try {
      const address = await ipc.friendJoinAddress(friend);
      if (!open.current) return;
      onClose();
      await play(instanceId, address);
    } catch (e) {
      if (open.current) fail(e);
    }
  };

  const prepare = async (c: JoinCheck, instanceId: string | null) => {
    setStep({ at: "preparing" });
    // Messages about the download name the instance that receives it.
    const title = instances.find((i) => i.id === instanceId)?.name ?? c.manifest.name;
    try {
      const done = await runInstall(title, instanceId === null, instanceId, () => ipc.friendJoinPrepare(c.manifest, instanceId));
      addPending(done.instanceId, done.blockedFiles);
      if (!open.current) return;
      if (done.blockedFiles.length + done.failedFiles.length + done.unavailable.length > 0) setStep({ at: "pending", done });
      else await enter(done.instanceId);
    } catch (e) {
      if (!open.current) return;
      if (isCancelled(e)) setStep({ at: "plan", check: c });
      else fail(e);
    }
  };

  if (byHand) return <BlockedDialog instanceId={byHand} onClose={() => setByHand(null)} />;

  const busyGame = launch.phase !== "idle";
  const loaderName = (l: string) => ({ vanilla: "Vanilla", fabric: "Fabric", quilt: "Quilt", forge: "Forge", neoforge: "NeoForge" })[l] ?? l;
  const candidate = step.at === "plan" ? step.check.candidate : null;
  // The instance may have been deleted while the dialog was open.
  const usable = candidate && instances.some((i) => i.id === candidate.instanceId) ? candidate : null;
  const left = step.at === "pending" ? pending[step.done.instanceId]?.length ?? 0 : 0;
  // Files handled by hand since the download ended no longer count.
  const missing = step.at === "pending" ? left + step.done.failedFiles.length + step.done.unavailable.length : 0;

  return (
    <Dialog
      wide
      title={t(`Join ${friend}`, `Unirme a ${friend}`)}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{step.at === "plan" ? t("Cancel", "Cancelar") : t("Close", "Cerrar")}</Button>
          {step.at === "failed" && step.code !== "join_incompatible" && <Button variant="primary" onClick={check}>{t("Try again", "Reintentar")}</Button>}
          {step.at === "plan" && usable && (usable.different.length > 0 || usable.extra > 0) && (
            <Button disabled={busyGame} onClick={() => void prepare(step.check, null)}>{t("Install a separate copy", "Instalar copia aparte")}</Button>
          )}
          {step.at === "plan" && (
            <Button variant="primary" disabled={busyGame} onClick={() => void (usable && usable.add.length === 0 ? enter(usable.instanceId) : prepare(step.check, usable?.instanceId ?? null))}>
              {!usable ? t("Install and join", "Instalar y entrar") : usable.add.length === 0 ? t("Join", "Entrar") : t(`Add ${usable.add.length} and join`, `Agregar ${usable.add.length} y entrar`)}
            </Button>
          )}
          {step.at === "pending" && left > 0 && <Button onClick={() => setByHand(step.done.instanceId)}>{t("Download by hand", "Descargar a mano")}</Button>}
          {step.at === "pending" && <Button variant="primary" disabled={busyGame} onClick={() => void enter(step.done.instanceId)}>{missing > 0 ? t("Join anyway", "Entrar igual") : t("Join", "Entrar")}</Button>}
        </>
      }
    >
      <div className="chat-peer">
        <SkinHead name={friend} size={32} skin={findSkin(friends, friend)} />
        <strong>{friend}</strong>
      </div>

      {step.at === "checking" && <p className="dialog-text join-status" role="status">{t("Looking at what they are playing and comparing it with your instances…", "Viendo a qué juega y comparándolo con tus instancias…")}</p>}
      {step.at === "launching" && <p className="dialog-text join-status" role="status">{t("Opening the game…", "Abriendo el juego…")}</p>}
      {step.at === "failed" && <p className="notice notice-err join-status" role="alert">{explain(t, friend, step.code, step.message)}</p>}
      {step.at === "preparing" && (
        <p className="dialog-text join-status" role="status">
          {install?.message ?? t("Preparing the download…", "Preparando la descarga…")}
          <br />
          {t("If you close this, the download goes on but the game does not open by itself.", "Si cerrás esto, la descarga sigue, pero el juego no se abre solo.")}
        </p>
      )}

      {step.at === "plan" && (
        <>
          <p className="dialog-text join-status">
            Minecraft {step.check.manifest.mcVersion} · {loaderName(step.check.manifest.loader)} · {step.check.manifest.mods.filter((m) => m.kind === "mods").length} mods
          </p>
          <p className="dialog-text">
            {!usable
              ? t(`None of your instances fits. A new one, "${step.check.manifest.name}", will be created.`, `Ninguna de tus instancias sirve. Se va a crear una nueva, "${step.check.manifest.name}".`)
              : usable.add.length === 0
                ? t(`Your instance "${usable.name}" is ready.`, `Tu instancia "${usable.name}" ya está lista.`)
                : t(`These files are added to "${usable.name}". Nothing of yours is removed or replaced.`, `Estos archivos se agregan a "${usable.name}". No se borra ni se reemplaza nada tuyo.`)}
          </p>
          {busyGame && <p className="notice notice-warn join-status" role="status">{t("Close the game that is running first.", "Primero cerrá el juego que está abierto.")}</p>}
          {!usable && step.check.manifest.modpack && <p className="dialog-text join-status">{t(`It includes the modpack "${step.check.manifest.modpack.name}" with its own files.`, `Incluye el modpack "${step.check.manifest.modpack.name}" con sus propios archivos.`)}</p>}
          {usable ? (
            <>
              <Names title={t("To be added", "Se agregan")} names={usable.add} />
              <Names title={t("You have another version (yours is kept; the game may not let you in)", "Tenés otra versión (se deja la tuya; puede que no te deje entrar)")} names={usable.different} />
              <Names title={t("Only your friend has these files: ask for them", "Estos archivos solo los tiene tu amigo: pedíselos")} names={usable.unavailable} />
              {usable.extra > 0 && <p className="dialog-text join-status">{t(`Your instance has mods theirs does not (${usable.extra}). If it does not let you in, use a separate copy.`, `Tu instancia tiene mods que la suya no (${usable.extra}). Si no te deja entrar, usá una copia aparte.`)}</p>}
            </>
          ) : (
            <Names title={t("To be downloaded", "Se descargan")} names={step.check.manifest.mods.map((m) => m.name)} />
          )}
        </>
      )}

      {step.at === "pending" && (
        <>
          <p className={`notice ${missing > 0 ? "notice-warn" : "notice-ok"} join-status`} role="status">
            {missing > 0
              ? t("The instance is ready, but some files are still missing. The game may not let you in without them.", "La instancia está lista, pero faltan archivos. Sin ellos puede que no te deje entrar.")
              : t("The instance is ready.", "La instancia está lista.")}
          </p>
          <Names title={t(`To download by hand (${left})`, `Para descargar a mano (${left})`)} names={(pending[step.done.instanceId] ?? []).map((f) => f.name)} />
          <Names title={t("Failed to download", "No se pudieron descargar")} names={step.done.failedFiles.map((f) => f.name)} />
          <Names title={t("Only your friend has these files: ask for them", "Estos archivos solo los tiene tu amigo: pedíselos")} names={step.done.unavailable} />
        </>
      )}
    </Dialog>
  );
}
