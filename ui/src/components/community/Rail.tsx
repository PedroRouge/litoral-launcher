import { useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { communityError } from "../../lib/communityText";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { CommunityDetail } from "../../lib/types";
import { BackIcon, PlusIcon } from "../glass/Icons";
import type { OpenDialog } from "./CommunityScreen";
import { VoiceList } from "./VoiceList";

interface Props {
  detail: CommunityDetail | null;
  selected: number | null;
  channel: number | null;
  onSelect: (community: number, channel?: number | null) => void;
  onBack: () => void;
  onDialog: (d: OpenDialog) => void;
  onChanged: (go?: { community: number }) => void;
}

/** Invitations, then my communities; the open one unfolds its channels. */
export function Rail({ detail, selected, channel, onSelect, onBack, onDialog, onChanged }: Props) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { communities, communityInvites, notify } = useLauncher();
  const [answering, setAnswering] = useState<number | null>(null);
  const unread = (n: number) => n > 0 && <b className="peer-unread" aria-label={t(`${n} unread`, `${n} sin leer`)}>{n > 99 ? "99+" : n}</b>;

  const answer = async (id: number, accept: boolean) => {
    setAnswering(id);
    try {
      await ipc.communityAction({ kind: "respond", id, accept });
      onChanged(accept ? { community: id } : undefined);
    } catch (e) {
      const err = toAppError(e);
      notify(communityError(language, err.code, err.message), "err");
      onChanged();
    } finally {
      setAnswering(null);
    }
  };

  return (
    <aside className="chat-rail">
      <button type="button" className="chat-back" onClick={onBack}>
        <BackIcon width={17} height={17} />
        <span>{t("Back", "Volver")}</span>
      </button>
      <nav aria-label={t("Communities", "Comunidades")}>
        {communityInvites.map((i) => (
          <div className="comm-invite" key={i.id} role="group" aria-label={t(`Invitation to ${i.name}`, `Invitación a ${i.name}`)}>
            <p><strong>{i.name}</strong><span>{t(`${i.from} invited you`, `Te invitó ${i.from}`)}</span></p>
            <div>
              <button type="button" className="comm-yes" disabled={answering === i.id} onClick={() => void answer(i.id, true)}>{t("Join", "Unirme")}</button>
              <button type="button" className="clink" disabled={answering === i.id} onClick={() => void answer(i.id, false)}>{t("Decline", "Rechazar")}</button>
            </div>
          </div>
        ))}
        {(communities ?? []).map((c) => {
          const open = c.id === selected;
          return (
            <div key={c.id} className="comm-group" data-open={open || undefined}>
              <button type="button" className="comm-name" aria-expanded={open} data-muted={c.muted || undefined} onClick={() => onSelect(c.id)}>
                <span>{c.name}</span>
                {!open && !c.muted && unread(c.unread)}
              </button>
              {open && detail && (
                <>
                <p className="comm-kind">{t("Text", "Texto")}</p>
                <ul>
                  {detail.channels.map((h) => (
                    <li key={h.id}>
                      <button type="button" className="comm-channel" data-on={h.id === channel} data-unread={(h.unread > 0 && h.id !== channel) || undefined} aria-current={h.id === channel ? "page" : undefined} onClick={() => onSelect(c.id, h.id)}>
                        <i aria-hidden="true">#</i>
                        <span>{h.name}</span>
                        {h.id !== channel && !c.muted && unread(h.unread)}
                      </button>
                    </li>
                  ))}
                  {detail.owner && (
                    <li>
                      <button type="button" className="comm-channel comm-add" onClick={() => onDialog("newChannel")}>
                        <PlusIcon width={13} height={13} />
                        <span>{t("Add channel", "Agregar canal")}</span>
                      </button>
                    </li>
                  )}
                </ul>
                <VoiceList detail={detail} onDialog={onDialog} />
                </>
              )}
            </div>
          );
        })}
      </nav>
      <button type="button" className="chat-back comm-new" onClick={() => onDialog("new")}>
        <PlusIcon width={16} height={16} />
        <span>{t("New community", "Nueva comunidad")}</span>
      </button>
    </aside>
  );
}
