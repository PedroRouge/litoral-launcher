import { useCallback, useEffect, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { useOpenExternal } from "../../hooks/useOpenExternal";
import { ipc, prefs, toAppError } from "../../lib/ipc";
import { dashed } from "../../lib/inviteCode";
import { inviteStore, useInviteCode } from "../../lib/inviteStore";
import { tx, useLanguage } from "../../lib/language";
import { DEFAULT_LITORAL_SERVER } from "../../lib/litoral";
import type { FriendInviteInfo } from "../../lib/types";
import { JoinDialog } from "../cf/JoinDialog";
import { Button, Dialog } from "../glass/Glass";
import { SkinHead } from "../glass/Sidebar";

type Step =
  | { at: "loading" }
  | { at: "ask"; info: FriendInviteInfo; accepting: boolean }
  | { at: "accepted"; info: FriendInviteInfo; already: boolean }
  | { at: "failed"; code: string | null; message: string };

/** A dead or own code cannot work later; anything else is worth keeping. */
const FINAL = ["invite_invalid", "self"];

function InviteDialog({ code, onJoin, onLater }: { code: string; onJoin: (friend: string) => void; onLater: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { refreshFriends } = useLauncher();
  const [step, setStep] = useState<Step>({ at: "loading" });

  const fail = useCallback((e: unknown) => {
    const a = toAppError(e);
    setStep({ at: "failed", code: a.code, message: a.message });
  }, []);
  const lookup = useCallback(() => {
    setStep({ at: "loading" });
    ipc.friendInviteLookup(code).then((info) => setStep({ at: "ask", info, accepting: false }), fail);
  }, [code, fail]);
  useEffect(lookup, [lookup]);

  const accept = async (info: FriendInviteInfo) => {
    setStep({ at: "ask", info, accepting: true });
    try {
      const done = await ipc.friendInviteRedeem(code);
      await refreshFriends().catch(() => undefined);
      setStep({ at: "accepted", info, already: done.already });
    } catch (e) {
      fail(e);
    }
  };

  const done = () => inviteStore.clear();
  const info = step.at === "ask" || step.at === "accepted" ? step.info : null;
  const name = info?.inviter.username ?? "";
  const isFriend = step.at === "accepted" || info?.relation === "friends";
  const pending = step.at === "ask" && info!.relation !== "friends" && info!.relation !== "self";
  const failed = step.at === "failed" ? step : null;
  const final = !!failed?.code && FINAL.includes(failed.code);
  const busy = step.at === "ask" && step.accepting;

  const close = () => {
    if (busy) return;
    if (failed && !final) return onLater();
    done();
  };

  const errorText = () => {
    if (!failed) return "";
    if (failed.code === "self") return t("That is your own invitation.", "Esa es tu propia invitación.");
    if (failed.code === "auth_rate_limited") return t("Too many attempts. Wait a few minutes and try again.", "Demasiados intentos. Esperá unos minutos y probá de nuevo.");
    if (failed.code === "auth_session_expired") return t("Your session expired. Sign out, sign in again and the invitation will still be here.", "Tu sesión venció. Cerrá sesión, volvé a entrar y la invitación va a seguir acá.");
    if (failed.code === "auth_server") return t("Could not reach the server. Check your connection.", "No se pudo contactar el servidor. Revisá tu conexión.");
    return failed.message;
  };

  return (
    <Dialog
      title={t("Friend invitation", "Invitación de amistad")}
      onClose={close}
      footer={
        <>
          <Button disabled={busy} onClick={close}>{pending ? t("Not now", "Ahora no") : t("Close", "Cerrar")}</Button>
          {failed && !final && failed.code !== "auth_session_expired" && <Button variant="primary" onClick={lookup}>{t("Try again", "Reintentar")}</Button>}
          {pending && <Button variant="primary" disabled={busy} onClick={() => void accept(info!)}>{busy ? t("Adding", "Agregando") : t(`Add ${name}`, `Agregar a ${name}`)}</Button>}
          {isFriend && info!.hosting && <Button variant="primary" onClick={() => { done(); onJoin(name); }}>{t("Prepare to join", "Preparar para entrar")}</Button>}
        </>
      }
    >
      {step.at === "loading" && <p className="dialog-text" role="status">{t("Checking the invitation…", "Revisando la invitación…")}</p>}
      {failed && <p className="notice notice-err" role="alert">{errorText()}</p>}
      {info && (
        <div className="invite-card">
          <SkinHead name={name} size={56} skin={info.inviter.skin} />
          <div>
            {info.relation === "self" ? (
              <>
                <strong>{t("This is your own link", "Este es tu propio link")}</strong>
                <p>{t("Send it to a friend. It works once.", "Mandáselo a un amigo. Sirve una sola vez.")}</p>
              </>
            ) : isFriend ? (
              <div role="status">
                <strong>{step.at === "accepted" && !step.already ? t(`You and ${name} are now friends`, `Ahora vos y ${name} son amigos`) : t(`You are already friends with ${name}`, `Ya sos amigo de ${name}`)}</strong>
                <p>{info.hosting ? t(`${name} has a game open now. The launcher can get your instance ready.`, `${name} tiene una partida abierta ahora. El launcher puede preparar tu instancia.`) : t("You will find them in Friends.", "Lo vas a ver en Amigos.")}</p>
              </div>
            ) : (
              <>
                <strong>{t(`${name} invites you to play`, `${name} te invita a jugar`)}</strong>
                <p>{t("If you accept, you become friends: you can see when the other is online and join their games. Only accept invitations from people you know.", "Si aceptás, quedan como amigos: cada uno ve cuándo el otro está conectado y puede sumarse a sus partidas. Aceptá solo invitaciones de gente que conocés.")}</p>
              </>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}

/**
 * Watches for `litoral://` links. Signed out it shows a bar that does not block signing in;
 * signed in it asks before anything is redeemed.
 */
export function InviteHost() {
  const { litoral } = useLauncher();
  const openLink = useOpenExternal();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const code = useInviteCode();
  /** Put aside until the next start, after an error that may pass. */
  const [later, setLater] = useState<string | null>(null);
  const [joining, setJoining] = useState<string | null>(null);

  useEffect(() => {
    const take = () => void ipc.friendInviteTake().then((c) => {
      if (c && inviteStore.offer(c)) setLater(null);
    }, () => undefined);
    take();
    return ipc.onFriendInvite(take);
  }, []);

  const openWeb = () => {
    const server = (prefs.loadLitoralServer() || DEFAULT_LITORAL_SERVER).replace(/\/+$/, "").replace(/\/yggdrasil$/, "");
    const url = /^https?:\/\//i.test(server) ? server : `https://${server}`;
    void openLink(`${url}/i/${dashed(code!)}`);
  };

  return (
    <>
      {code && !litoral && (
        <aside className="invite-bar" role="status">
          <p>
            <strong>{t("A friend invited you to play.", "Un amigo te invitó a jugar.")}</strong>{" "}
            {t("Sign in with your Litoral account and the invitation will be waiting.", "Entrá con tu cuenta Litoral y la invitación te va a estar esperando.")}
          </p>
          <Button onClick={openWeb}>{t("No account? Open on the web", "¿No tenés cuenta? Abrir en la web")}</Button>
          <Button variant="ghost" onClick={() => inviteStore.clear()}>{t("Discard", "Descartar")}</Button>
        </aside>
      )}
      {code && litoral && code !== later && <InviteDialog key={code} code={code} onJoin={setJoining} onLater={() => setLater(code)} />}
      {joining && <JoinDialog friend={joining} onClose={() => setJoining(null)} />}
    </>
  );
}
