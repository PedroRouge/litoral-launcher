import { useEffect } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { tx, useLanguage } from "../../lib/language";
import { ipc } from "../../lib/ipc";
import type { CommunityChannel, CommunityDetail } from "../../lib/types";
import { Thread } from "../chat/Thread";
import { useConversation } from "../chat/useConversation";
import type { useUploads } from "../chat/useUploads";
import { Button } from "../glass/Glass";
import { FriendsIcon, SettingsIcon } from "../glass/Icons";
import type { OpenDialog } from "./CommunityScreen";

interface Props {
  detail: CommunityDetail;
  channel: CommunityChannel;
  uploads: ReturnType<typeof useUploads>;
  sentTick: number;
  membersOpen: boolean;
  onMembers: () => void;
  onDialog: (d: OpenDialog) => void;
  /** The channel was just read: its counter is out of date. */
  onRead: () => void;
}

export function ChannelPane({ detail, channel, uploads, sentTick, membersOpen, onMembers, onDialog, onRead }: Props) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { litoral, litoralSkin } = useLauncher();
  const id = channel.id;
  const chat = useConversation<string[]>(`#${id}`, (after) => ipc.communityMessages(id, after), []);
  const me = litoral?.name ?? t("Me", "Yo");
  const online = detail.members.filter((m) => m.online).length;
  const [first, second, ...rest] = chat.typing;

  useEffect(() => { if (sentTick) chat.refresh(); }, [sentTick, chat.refresh]);
  useEffect(() => { if (chat.loaded) onRead(); }, [chat.loaded, onRead]);

  const typingText = !first
    ? null
    : !second
      ? t(`${first} is typing…`, `${first} está escribiendo…`)
      : rest.length
        ? t("Several people are typing…", "Varios están escribiendo…")
        : t(`${first} and ${second} are typing…`, `${first} y ${second} están escribiendo…`);

  return (
    <section className="conv" aria-label={t(`Channel ${channel.name}`, `Canal ${channel.name}`)}>
      <header className="conv-head">
        <div>
          <h1><i aria-hidden="true">#</i>{channel.name}</h1>
          <p>{detail.name}, {t(`${online} online`, `${online} en línea`)}</p>
        </div>
        <div className="comm-tools">
          {detail.owner && <Button onClick={() => onDialog("editChannel")}>{t("Edit channel", "Editar canal")}</Button>}
          <Button className="comm-icon" aria-label={t("Community settings", "Ajustes de la comunidad")} title={t("Community settings", "Ajustes de la comunidad")} onClick={() => onDialog("community")}><SettingsIcon width={16} height={16} /></Button>
          <Button className="comm-icon" aria-pressed={membersOpen} aria-label={t("Members", "Miembros")} title={t("Members", "Miembros")} onClick={onMembers}><FriendsIcon width={16} height={16} /></Button>
        </div>
      </header>

      <Thread
        conversation={chat}
        target={{
          key: `#${id}`,
          placeholder: t(`Message #${channel.name}`, `Mensaje en #${channel.name}`),
          send: (text, replyTo) => ipc.communityAction({ kind: "send", channelId: id, text, replyTo }),
          typing: () => ipc.communityAction({ kind: "typing", channelId: id }),
          upload: { to: "", channel: id },
        }}
        typingText={typingText}
        authorOf={(m) => (m.mine ? me : m.from ?? "")}
        skinOf={(m) => (m.mine ? litoralSkin : detail.members.find((x) => x.username === m.from)?.skin)}
        react={(messageId, emoji, on) => ipc.communityAction({ kind: "react", channelId: id, messageId, emoji, on })}
        empty={
          <>
            <h2>{t(`This is #${channel.name}`, `Esto es #${channel.name}`)}</h2>
            <p>{t("Write the first message. Messages and files are kept for 30 days.", "Escribí el primer mensaje. Los mensajes y archivos se guardan 30 días.")}</p>
          </>
        }
        pending={uploads.uploads.filter((u) => u.file.channel === id)}
        uploads={uploads}
      />
    </section>
  );
}
