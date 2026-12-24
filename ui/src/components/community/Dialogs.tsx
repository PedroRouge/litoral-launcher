import { useState } from "react";
import type { FormEvent } from "react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { MAX_CHANNEL_NAME, MAX_COMMUNITY_NAME, channelSlug, isChannelName } from "../../lib/community";
import { communityError } from "../../lib/communityText";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { CommunityAction, CommunityDetail, CommunityResult } from "../../lib/types";
import { Button, Dialog, Field, Toggle } from "../glass/Glass";
import { SkinHead } from "../glass/Sidebar";

type Changed = (go?: { community: number; channel?: number | null }) => void;

/** Outside the screen: inside it a dialog is clipped by the columns. */
const onTop = (node: ReactNode) => createPortal(node, document.querySelector(".window") ?? document.body);

/** Runs one action, keeping the dialog open with the reason when the server refuses. */
function useAction() {
  const { language } = useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** False when the server refused. */
  const run = async (action: CommunityAction, done: (r: CommunityResult) => void): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      done(await ipc.communityAction(action));
      return true;
    } catch (e) {
      const err = toAppError(e);
      setError(communityError(language, err.code, err.message));
      return false;
    } finally {
      setBusy(false);
    }
  };
  /** The reason no longer applies once the player types something else. */
  const clear = () => setError(null);
  return { busy, error, run, clear };
}

export function ConfirmDialog({ title, text, confirm, action, onClose, onDone }: { title: string; text: string; confirm: string; action: CommunityAction; onClose: () => void; onDone: () => void }) {
  const { language } = useLanguage();
  const { busy, error, run } = useAction();
  return onTop(
    <Dialog
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{tx(language, "Cancel", "Cancelar")}</Button>
          <Button variant="danger" disabled={busy} onClick={() => void run(action, () => { onClose(); onDone(); })}>{confirm}</Button>
        </>
      }
    >
      <p className="dialog-text">{text}</p>
      {error && <p className="form-err dialog-err" role="alert">{error}</p>}
    </Dialog>,
  );
}

export function NewCommunityDialog({ onClose, onChanged }: { onClose: () => void; onChanged: Changed }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { busy, error, run, clear } = useAction();
  const [name, setName] = useState("");
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || !name.trim()) return;
    void run({ kind: "create", name }, (r) => {
      onClose();
      onChanged(r.id ? { community: r.id, channel: r.channelId } : undefined);
    });
  };
  return onTop(
    <Dialog
      title={t("New community", "Nueva comunidad")}
      onClose={onClose}
      footer={<><Button onClick={onClose}>{t("Cancel", "Cancelar")}</Button><Button variant="primary" disabled={busy || !name.trim()} onClick={() => submit()}>{t("Create community", "Crear comunidad")}</Button></>}
    >
      <form onSubmit={submit}>
        <Field label={t("Name", "Nombre")} hint={t("It starts with a #general channel. Then invite your friends.", "Arranca con el canal #general. Después invitá a tus amigos.")}>
          <input className="input" value={name} maxLength={MAX_COMMUNITY_NAME} onChange={(e) => { setName(e.target.value); clear(); }} aria-label={t("Community name", "Nombre de la comunidad")} autoFocus />
        </Field>
      </form>
      {error && <p className="form-err dialog-err" role="alert">{error}</p>}
    </Dialog>,
  );
}

/** A new channel, or the name and deletion of an existing one. */
export function ChannelDialog({ community, channel, last, voice = false, onClose, onChanged }: { community: number; channel?: { id: number; name: string }; last?: boolean; voice?: boolean; onClose: () => void; onChanged: Changed }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { busy, error, run, clear } = useAction();
  const [name, setName] = useState(channel?.name ?? "");
  const [removing, setRemoving] = useState(false);
  const valid = isChannelName(name);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || !valid) return;
    const action: CommunityAction = channel
      ? { kind: voice ? "renameVoice" : "renameChannel", channelId: channel.id, name }
      : { kind: voice ? "createVoice" : "createChannel", id: community, name };
    void run(action, (r) => {
      onClose();
      // A voice channel is not somewhere to read, so the open text channel stays.
      onChanged(voice ? undefined : { community, channel: channel?.id ?? r.id });
    });
  };

  if (removing && channel) {
    const label = voice ? channel.name : `#${channel.name}`;
    return (
      <ConfirmDialog
        title={t(`Delete ${label}?`, `¿Borrar ${label}?`)}
        text={voice
          ? t("Whoever is inside is disconnected.", "Se desconecta a quien esté adentro.")
          : t("Its messages and files are deleted for everyone. This cannot be undone.", "Sus mensajes y archivos se borran para todos. No se puede deshacer.")}
        confirm={t("Delete channel", "Borrar canal")}
        action={{ kind: voice ? "deleteVoice" : "deleteChannel", channelId: channel.id }}
        onClose={() => setRemoving(false)}
        onDone={() => {
          onClose();
          onChanged(voice ? undefined : { community });
          // The button that opened this goes away with the channel.
          const next = voice ? '.comm-channel[data-on="true"]' : ".comm-group[data-open] .comm-name";
          window.setTimeout(() => document.querySelector<HTMLElement>(next)?.focus(), 0);
        }}
      />
    );
  }
  return onTop(
    <Dialog
      title={channel ? (voice ? t("Edit voice channel", "Editar canal de voz") : t("Edit channel", "Editar canal")) : voice ? t("New voice channel", "Nuevo canal de voz") : t("New channel", "Nuevo canal")}
      onClose={onClose}
      footer={
        <>
          {channel && !last && <Button variant="danger" className="comm-left" onClick={() => setRemoving(true)}>{t("Delete channel", "Borrar canal")}</Button>}
          <Button onClick={onClose}>{t("Cancel", "Cancelar")}</Button>
          <Button variant="primary" disabled={busy || !valid} onClick={() => submit()}>{channel ? t("Save name", "Guardar nombre") : t("Create channel", "Crear canal")}</Button>
        </>
      }
    >
      <form onSubmit={submit}>
        <Field label={t("Name", "Nombre")} hint={valid ? `${voice ? "" : "#"}${channelSlug(name)}` : t("Letters, numbers and dashes.", "Letras, números y guiones.")}>
          <input className="input" value={name} maxLength={MAX_CHANNEL_NAME} onChange={(e) => { setName(e.target.value); clear(); }} aria-label={t("Channel name", "Nombre del canal")} autoFocus spellCheck={false} />
        </Field>
      </form>
      {error && <p className="form-err dialog-err" role="alert">{error}</p>}
    </Dialog>,
  );
}

/** Invitations and notices for everyone; the name and deletion for the owner; leaving for the rest. */
export function CommunityDialog({ detail, onClose, onChanged }: { detail: CommunityDetail; onClose: () => void; onChanged: Changed }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { friends } = useLauncher();
  const { busy, error, run, clear } = useAction();
  const [name, setName] = useState(detail.name);
  const [muted, setMuted] = useState(detail.muted);
  const [invited, setInvited] = useState<string[]>([]);
  const [ending, setEnding] = useState(false);
  const inside = new Set([...detail.members.map((m) => m.username), ...invited]);
  const available = (friends?.friends ?? []).filter((f) => !inside.has(f.username));

  if (ending) {
    return (
      <ConfirmDialog
        title={detail.owner ? t(`Delete ${detail.name}?`, `¿Borrar ${detail.name}?`) : t(`Leave ${detail.name}?`, `¿Salir de ${detail.name}?`)}
        text={detail.owner
          ? t("Channels, messages and files are deleted for everyone. This cannot be undone.", "Los canales, mensajes y archivos se borran para todos. No se puede deshacer.")
          : t("To come back you need a new invitation.", "Para volver vas a necesitar otra invitación.")}
        confirm={detail.owner ? t("Delete community", "Borrar comunidad") : t("Leave community", "Salir de la comunidad")}
        action={{ kind: detail.owner ? "delete" : "leave", id: detail.id }}
        onClose={() => setEnding(false)}
        onDone={() => { onClose(); onChanged(); }}
      />
    );
  }
  return onTop(
    <Dialog
      title={detail.name}
      onClose={onClose}
      footer={
        <>
          <Button variant="danger" className="comm-left" onClick={() => setEnding(true)}>{detail.owner ? t("Delete community", "Borrar comunidad") : t("Leave community", "Salir de la comunidad")}</Button>
          <Button onClick={onClose}>{t("Close", "Cerrar")}</Button>
        </>
      }
    >
      <div className="comm-settings">
        {detail.owner && (
          <form className="comm-rename" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void run({ kind: "rename", id: detail.id, name }, () => onChanged()); }}>
            <Field label={t("Name", "Nombre")}>
              <input className="input" value={name} maxLength={MAX_COMMUNITY_NAME} onChange={(e) => { setName(e.target.value); clear(); }} aria-label={t("Community name", "Nombre de la comunidad")} />
            </Field>
            <Button type="submit" disabled={busy || !name.trim() || name.trim() === detail.name}>{t("Rename", "Renombrar")}</Button>
          </form>
        )}
        <div className="comm-switch">
          <span>{t("Silence notifications", "Silenciar avisos")}</span>
          <Toggle
            label={t("Silence notifications", "Silenciar avisos")}
            checked={muted}
            onChange={(on) => { setMuted(on); void run({ kind: "mute", id: detail.id, on }, () => onChanged()).then((ok) => { if (!ok) setMuted(!on); }); }}
          />
        </div>
        <div>
          <p className="field-label">{t("Invite friends", "Invitar amigos")}</p>
          {friends === null ? (
            <p className="field-hint">{t("Loading…", "Cargando…")}</p>
          ) : available.length === 0 ? (
            <p className="field-hint">{friends.friends.length === 0 ? t("Add friends first, from Friends.", "Primero agregá amigos desde Amigos.") : t("All your friends are in or invited.", "Todos tus amigos ya están o fueron invitados.")}</p>
          ) : (
            <ul className="comm-friends">
              {available.map((f) => (
                <li key={f.username}>
                  <SkinHead name={f.username} size={24} skin={f.skin} />
                  <span>{f.username}</span>
                  <Button disabled={busy} aria-label={t(`Invite ${f.username}`, `Invitar a ${f.username}`)} onClick={() => void run({ kind: "invite", id: detail.id, username: f.username }, () => { setInvited((all) => [...all, f.username]); onChanged(); })}>{t("Invite", "Invitar")}</Button>
                </li>
              ))}
            </ul>
          )}
          {invited.length > 0 && <p className="field-hint" role="status">{t(`Invitation sent to ${invited.join(", ")}.`, `Invitación enviada a ${invited.join(", ")}.`)}</p>}
        </div>
        {error && <p className="form-err" role="alert">{error}</p>}
      </div>
    </Dialog>,
  );
}
