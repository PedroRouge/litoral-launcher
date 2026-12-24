import { useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { sortMembers } from "../../lib/community";
import { tx, useLanguage } from "../../lib/language";
import type { CommunityDetail, CommunityMember } from "../../lib/types";
import { CloseIcon } from "../glass/Icons";
import { SkinHead } from "../glass/Sidebar";
import { ConfirmDialog } from "./Dialogs";

export function Members({ detail, onClose, onChanged }: { detail: CommunityDetail; onClose: () => void; onChanged: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { litoralSkin } = useLauncher();
  const [expel, setExpel] = useState<CommunityMember | null>(null);

  const state = (m: CommunityMember) => (m.invited ? t("Invited", "Invitado") : m.owner ? t("Owner", "Dueño") : m.online ? t("Online", "En línea") : t("Offline", "Desconectado"));

  return (
    <aside className="comm-members" aria-label={t("Members", "Miembros")}>
      <header>
        <h2>{t(`${detail.members.filter((m) => !m.invited).length} members`, `${detail.members.filter((m) => !m.invited).length} miembros`)}</h2>
        <button type="button" className="cicon" onClick={onClose} aria-label={t("Close members", "Cerrar miembros")}><CloseIcon width={15} height={15} /></button>
      </header>
      <ul>
        {sortMembers(detail.members).map((m) => (
          <li key={m.username} data-off={!m.online && !m.me}>
            <span className="peer-face">
              <SkinHead name={m.username} size={28} skin={m.me ? litoralSkin : m.skin} />
              <i data-s={m.online || m.me ? "online" : "offline"} aria-hidden="true" />
            </span>
            <span className="peer-text">
              <strong>{m.username}</strong>
              <span>{m.me && !m.owner ? t("You", "Vos") : state(m)}</span>
            </span>
            {detail.owner && !m.me && (
              <button type="button" className="cicon comm-expel" onClick={() => setExpel(m)} aria-label={m.invited ? t(`Cancel the invitation to ${m.username}`, `Cancelar la invitación a ${m.username}`) : t(`Expel ${m.username}`, `Expulsar a ${m.username}`)} title={m.invited ? t("Cancel invitation", "Cancelar invitación") : t("Expel", "Expulsar")}>
                <CloseIcon width={13} height={13} />
              </button>
            )}
          </li>
        ))}
      </ul>
      {expel && (
        <ConfirmDialog
          title={expel.invited ? t(`Cancel the invitation to ${expel.username}?`, `¿Cancelar la invitación a ${expel.username}?`) : t(`Expel ${expel.username}?`, `¿Expulsar a ${expel.username}?`)}
          text={expel.invited ? t("They will not be able to join with it.", "No va a poder entrar con ella.") : t("They lose access to the channels right away. Their messages stay.", "Pierde el acceso a los canales al instante. Sus mensajes quedan.")}
          confirm={expel.invited ? t("Cancel invitation", "Cancelar invitación") : t("Expel", "Expulsar")}
          action={{ kind: "kick", id: detail.id, username: expel.username }}
          onClose={() => setExpel(null)}
          onDone={onChanged}
        />
      )}
    </aside>
  );
}
