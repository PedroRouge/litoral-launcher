import { useInlineConfirm } from "../../lib/inlineConfirm";
import { useCallback, useEffect, useRef, useState } from "react";
import { ipc } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import { sharedError } from "../../lib/sharedText";
import type { Friend, ServerInfo, SharedList, SharedMember, SharedPreview, SharedTransfer } from "../../lib/types";
import { Button, Dialog, Field } from "../glass/Glass";
import { TransferStatus } from "./SharedProgress";
import "./shared.css";

const mb = (n: number) => `${Math.max(n / 1_048_576, n > 0 ? 0.1 : 0).toFixed(n < 10_485_760 ? 1 : 0)} MB`;

const STATE: Record<SharedMember["state"], [string, string]> = {
  current: ["Has the latest version", "Tiene la última versión"],
  waiting: ["Has not downloaded it yet", "Todavía no la descargó"],
  expired: ["Needs the files sent again", "Hay que enviarle los archivos de nuevo"],
};

export default function SharedDialog({ s, onClose, onChanged }: { s: ServerInfo; onClose: () => void; onChanged: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [list, setList] = useState<SharedList | null>(null);
  const [friends, setFriends] = useState<Friend[] | null>(null);
  const [preview, setPreview] = useState<SharedPreview | null>(null);
  const [friend, setFriend] = useState("");
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  useInlineConfirm(stopping, () => setStopping(false));
  const [removing, setRemoving] = useState("");
  useInlineConfirm(removing !== "", () => setRemoving(""));
  /** Holds the focus while the pressed button is disabled or gone, so it never leaves the dialog. */
  const statusRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const shared = list?.items.find((i) => i.id === s.sharedId) ?? null;
  const stopped = s.status === "stopped";

  const load = useCallback(async () => {
    try {
      const [l, f] = await Promise.all([ipc.sharedList(), ipc.friendsList()]);
      setList(l);
      setFriends(f?.friends ?? null);
    } catch (e) {
      setError(sharedError(language, e).message);
    }
  }, [language]);
  useEffect(() => void load(), [load]);
  // The size is measured before anything leaves the PC.
  useEffect(() => {
    if (s.sharedId || !stopped) return;
    let alive = true;
    ipc.sharedPreview(s.id).then(
      (p) => alive && setPreview(p),
      (e) => alive && setError(sharedError(language, e).message),
    );
    return () => { alive = false; };
  }, [s.id, s.sharedId, stopped, language]);

  // Working or done: the focus goes to a real control (the footer button), not to the status text.
  const focusFoot = () => statusRef.current?.closest('[role="dialog"]')?.querySelector<HTMLElement>(".dialog-foot button:not([disabled])")?.focus();
  const run = async (work: () => Promise<SharedTransfer | void>, after: (r: SharedTransfer | void) => string) => {
    focusFoot();
    setBusy(true);
    setError("");
    setNote("");
    try {
      const out = await work();
      setNote(after(out));
    } catch (e) {
      setError(sharedError(language, e).message);
    } finally {
      setBusy(false);
      onChanged();
      await load();
    }
  };
  const sent = (r: SharedTransfer | void) => {
    if (!r) return t("Done.", "Listo.");
    const size = mb(r.bytes);
    const manual = r.manualMods.length ? ` ${t("Download by hand:", "Descargá a mano:")} ${r.manualMods.join(", ")}.` : "";
    return (r.files === 0 ? t("Everything is already up to date.", "Ya está todo al día.") : (r.downloaded ? t(`Received ${size} from your friend.`, `Recibiste ${size} de tu amigo.`) : t(`Sent ${size} to your friends.`, `Enviaste ${size} a tus amigos.`))) + manual;
  };

  const invitable = (friends ?? []).filter((f) => !shared?.members.some((m) => m.username === f.username));
  const picked = invitable.some((f) => f.username === friend) ? friend : invitable[0]?.username ?? "";
  const over = !!preview && preview.bytes > preview.limit;
  const mine = shared ? shared.mine : !s.sharedId;
  const invite = () => void run(() => ipc.sharedShare(s.id, picked), () => t(`Sent. ${picked} has the invitation in your chat.`, `Enviado. ${picked} tiene la invitación en el chat.`));

  return (
    <Dialog
      wide
      title={s.sharedId ? t(`Shared server: ${s.name}`, `Servidor compartido: ${s.name}`) : t(`Share ${s.name}`, `Compartir ${s.name}`)}
      onClose={onClose}
      footer={<Button onClick={onClose}>{busy ? t("Continue in background", "Seguir en segundo plano") : t("Close", "Cerrar")}</Button>}
    >
      {!list && !error && <p role="status">{t("Loading", "Cargando")}</p>}
      {list && friends === null && <p>{t("Sign in with your Litoral account to share servers.", "Iniciá sesión con tu cuenta Litoral para compartir servidores.")}</p>}
      {!stopped && <p className="field-hint">{t("Stop the server to share it or to send changes. It also sends them by itself when it stops.", "Detené el servidor para compartirlo o enviar cambios. Al detenerlo también se envían solos.")}</p>}

      {!s.sharedId && stopped && !preview && !error && <p role="status">{t("Measuring what would be uploaded", "Calculando cuánto se subiría")}</p>}
      {!s.sharedId && preview && (
        <>
          <div className="shared-size">
            <strong>{mb(preview.bytes)}</strong>
            <div className="shared-meter" data-over={over || undefined} role="img" aria-label={t(`${mb(preview.bytes)} of ${mb(preview.limit)} allowed`, `${mb(preview.bytes)} de ${mb(preview.limit)} permitidos`)}>
              <i style={{ transform: `scaleX(${Math.min(preview.bytes / preview.limit, 1)})` }} />
            </div>
            <span className="field-hint">{t(`Compressed upload, limit ${mb(preview.limit)}. It stays online only until your friend downloads it (7 days at most).`, `Subida comprimida, límite ${mb(preview.limit)}. Queda en línea solo hasta que tu amigo la baje (7 días como máximo).`)}</span>
          </div>
          <div className="shared-facts">
            <span>{t(`Mods your friend downloads from Modrinth or CurseForge: ${preview.catalogMods}`, `Mods que tu amigo baja de Modrinth o CurseForge: ${preview.catalogMods}`)}</span>
            {preview.ownMods.length > 0 && <span>{t("Your own mods, uploaded:", "Mods propios, que se suben:")} {preview.ownMods.join(", ")}</span>}
            {preview.withheld.length > 0 && <span>{t("Not uploaded because they look like they contain keys:", "No se suben porque parecen tener claves:")} {preview.withheld.join(", ")}</span>}
          </div>
          {over && <p className="form-err" role="alert">{t("It is over the limit and cannot be shared.", "Supera el límite y no se puede compartir.")}</p>}
        </>
      )}

      {shared && (
        <>
          {shared.runningBy && <p role="status">{t(`${shared.runningBy} has it running now.`, `${shared.runningBy} lo tiene encendido ahora.`)}</p>}
          <ul className="shared-list" aria-label={t("People", "Personas")}>
            {shared.members.map((m) => (
              <li key={m.username}>
                <span>
                  <strong>{m.username}</strong>{m.me && ` (${t("you", "vos")})`}
                  <small className="field-hint">{t(...STATE[m.state])}</small>
                </span>
                {shared.mine && !m.me && (removing !== m.username ? (
                  <Button disabled={busy} onClick={() => setRemoving(m.username)}>{t("Remove access", "Quitar acceso")}</Button>
                ) : (
                  <span className="shared-row" role="group" aria-label={t(`Remove ${m.username}?`, `¿Quitar a ${m.username}?`)}>
                    <span>{t(`Remove ${m.username}?`, `¿Quitar a ${m.username}?`)}</span>
                    <Button autoFocus disabled={busy} onClick={() => setRemoving("")}>{t("Cancel", "Cancelar")}</Button>
                    <Button variant="danger" disabled={busy} onClick={() => { setRemoving(""); void run(() => ipc.sharedRemoveMember(shared.id, m.username), () => t(`${m.username} no longer has access.`, `${m.username} ya no tiene acceso.`)); }}>{t("Remove", "Quitar")}</Button>
                  </span>
                ))}
              </li>
            ))}
          </ul>
        </>
      )}

      {stopped && mine && friends && (invitable.length > 0 ? (
        <Field label={t("Friend", "Amigo")} hint={t("Only share with people you trust: the mods and scripts they add run on your PC.", "Compartí solo con gente de confianza: los mods y scripts que agreguen se ejecutan en tu PC.")}>
          <div className="shared-row">
            <select className="input" value={picked} disabled={busy} onChange={(e) => setFriend(e.target.value)} aria-label={t("Friend", "Amigo")}>
              {invitable.map((f) => <option key={f.username} value={f.username}>{f.username}</option>)}
            </select>
            <Button variant="primary" disabled={busy || over || (!s.sharedId && !preview)} onClick={invite}>{t("Send", "Enviar")}</Button>
          </div>
        </Field>
      ) : (
        !s.sharedId && <p>{t("Add a friend first, in the Friends section.", "Primero agregá un amigo, en la sección Amigos.")}</p>
      ))}

      <div className="shared-status" ref={statusRef} tabIndex={-1}>
        {busy && <TransferStatus id={s.id} fallback={t("Working", "Trabajando")} />}
        {note && <p role="status">{note}</p>}
        {error && <p className="form-err" role="alert">{error}</p>}
      </div>

      {s.sharedId && stopped && (
        <div className="shared-row">
          <Button variant="primary" disabled={busy} onClick={() => void run(() => ipc.sharedSync(s.id), sent)}>{t("Send or get changes", "Enviar o traer cambios")}</Button>
          {!stopping ? (
            <Button disabled={busy} onClick={() => setStopping(true)}>{mine ? t("Stop sharing", "Dejar de compartir") : t("Unlink", "Desvincular")}</Button>
          ) : (
            <div className="shared-confirm">
              <span>{t("Everyone keeps their local copy, but they stop syncing.", "Cada uno conserva su copia local, pero dejan de sincronizarse.")}</span>
              <span className="shared-confirm-actions">
                <Button autoFocus disabled={busy} onClick={() => { focusFoot(); setStopping(false); }}>{t("Cancel", "Cancelar")}</Button>
                <Button variant="danger" disabled={busy} onClick={() => void run(() => ipc.sharedStop(s.id), () => t("No longer shared.", "Ya no está compartido.")).then(onClose)}>{t("Confirm", "Confirmar")}</Button>
              </span>
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}
