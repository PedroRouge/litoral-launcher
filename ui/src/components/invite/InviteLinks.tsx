import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { copyText } from "../../lib/clipboard";
import { ipc, toAppError } from "../../lib/ipc";
import { dashed } from "../../lib/inviteCode";
import { inviteStore } from "../../lib/inviteStore";
import { tx, useLanguage } from "../../lib/language";
import type { NewFriendInvite, SentFriendInvite } from "../../lib/types";
import { Button } from "../glass/Glass";

/** Accepts a code, the web link or a `litoral://` link; the dialog asks before anything happens. */
export function PasteInvite() {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [text, setText] = useState("");
  const [bad, setBad] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!inviteStore.offer(text)) return setBad(true);
    setText("");
  };
  return (
    <form onSubmit={submit} className="paste-invite" noValidate>
      <div className="friends-add">
        <input className="input" value={text} maxLength={256} onChange={(e) => { setText(e.target.value); setBad(false); }} aria-invalid={bad} placeholder={t("Paste a code or invitation link", "Pegá un código o link de invitación")} aria-label={t("Invitation code or link", "Código o link de invitación")} autoComplete="off" spellCheck={false} />
        <Button type="submit" disabled={!text.trim()}>{t("Use invitation", "Usar invitación")}</Button>
      </div>
      {bad && <p className="field-hint field-hint-err" role="alert">{t("That is not an invitation. A code has 16 letters and numbers.", "Eso no es una invitación. El código tiene 16 letras y números.")}</p>}
    </form>
  );
}

export function InviteLinks() {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [list, setList] = useState<SentFriendInvite[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [created, setCreated] = useState<NewFriendInvite | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [revoking, setRevoking] = useState<number | null>(null);

  // Confirmations are for a moment, not for the rest of the session.
  useEffect(() => {
    if (!note) return;
    const id = window.setTimeout(() => setNote(""), 6000);
    return () => window.clearTimeout(id);
  }, [note]);

  const load = useCallback(() => {
    setListError(null);
    ipc.friendInvitesList().then(setList, (e) => setListError(toAppError(e).message));
  }, []);
  useEffect(load, [load]);

  const date = (s: number) => new Date(s * 1000).toLocaleDateString(language === "es" ? "es-AR" : "en-US", { day: "numeric", month: "short" });

  const copy = async (url: string) => {
    setNote((await copyText(url)) ? t("Link copied. Send it to one friend.", "Link copiado. Mandáselo a un amigo.") : t("Could not copy. Select the link and copy it by hand.", "No se pudo copiar. Seleccioná el link y copialo a mano."));
  };

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNote("");
    try {
      await f();
    } catch (e) {
      setError(toAppError(e).message);
    } finally {
      setBusy(false);
      load();
    }
  };

  const create = () => run(async () => {
    const invite = await ipc.friendInviteCreate();
    setCreated(invite);
    await copy(invite.url);
  });

  return (
    <section className="friends-group">
      <h2>{t("Invite with a link", "Invitar con un link")}</h2>
      <p className="friend-sub friend-help">{t("For someone who does not have the launcher yet. Each link works once and lasts 7 days; whoever uses it becomes your friend.", "Para alguien que todavía no tiene el launcher. Cada link sirve una vez y dura 7 días; quien lo use queda como tu amigo.")}</p>
      <div className="friends-add">
        <Button variant="primary" disabled={busy} onClick={() => void create()}>{busy && revoking === null ? t("Creating", "Creando") : t("Create link", "Crear link")}</Button>
      </div>
      {created && (
        <div className="invite-made">
          <div>
            <strong className="invite-code" aria-label={t("Invitation code", "Código de invitación")}>{dashed(created.code)}</strong>
            <code className="invite-url" tabIndex={0} aria-label={t("Invitation link", "Link de invitación")}>{created.url}</code>
          </div>
          <Button onClick={() => void copy(created.url)}>{t("Copy link", "Copiar link")}</Button>
        </div>
      )}
      <p className="friends-note" role="status">{note}</p>
      {error && <p className="form-err" role="alert">{error}</p>}
      {listError && <p className="form-err" role="alert">{listError} <button type="button" className="link" onClick={load}>{t("Try again", "Reintentar")}</button></p>}
      {!list && !listError && <p className="field-hint" role="status">{t("Loading your links…", "Cargando tus links…")}</p>}
      {list?.length === 0 && <p className="field-hint">{t("You have not created any link yet.", "Todavía no creaste ningún link.")}</p>}
      {!!list?.length && (
        <ul className="rows">
          {list.map((i) => (
            <li key={i.id} className="row-item" data-off={!!i.usedAt || undefined}>
              <span className="row-main">
                <strong>{i.usedAt ? t(`Used by ${i.usedBy ?? "a player"}`, `La usó ${i.usedBy ?? "un jugador"}`) : t("Waiting to be used", "Sin usar")}</strong>
                <small>{t(`Created ${date(i.createdAt)}, expires ${date(i.expiresAt)}`, `Creado el ${date(i.createdAt)}, vence el ${date(i.expiresAt)}`)}</small>
              </span>
              {revoking === i.id ? (
                <span className="row-end">
                  <Button autoFocus onClick={() => setRevoking(null)}>{t("Keep", "Conservar")}</Button>
                  <Button variant="danger" disabled={busy} onClick={() => void run(async () => {
                    await ipc.friendInviteRevoke(i.id);
                    if (created?.id === i.id) setCreated(null);
                    setRevoking(null);
                    setNote(t("Link revoked.", "Link anulado."));
                  })}>{i.usedAt ? t("Remove entry", "Quitar de la lista") : t("Revoke link", "Anular link")}</Button>
                </span>
              ) : (
                <span className="row-end">
                  <Button variant="ghost" onClick={() => setRevoking(i.id)}>{i.usedAt ? t("Remove", "Quitar") : t("Revoke", "Anular")}</Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
