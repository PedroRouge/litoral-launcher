import { useCallback, useEffect, useState } from "react";
import { useCall } from "../../hooks/useCall";
import { useLauncher } from "../../hooks/useLauncher";
import { pickChannel, pickCommunity } from "../../lib/community";
import { communityError } from "../../lib/communityText";
import { tx, useLanguage } from "../../lib/language";
import { clearAttachments } from "../chat/attachmentStore";
import { useUploads } from "../chat/useUploads";
import { Button } from "../glass/Glass";
import { ChannelPane } from "./ChannelPane";
import { ChannelDialog, CommunityDialog, NewCommunityDialog } from "./Dialogs";
import { Members } from "./Members";
import { Rail } from "./Rail";
import { useCommunity } from "./useCommunity";
import "../chat/chat.css";
import "./community.css";

const LAST = "litoral.community";
/** Below this width the member list opens on top of the messages instead of beside them. */
const ROOMY = 1100;

interface Last {
  community: number | null;
  channel: number | null;
}

/** Where the player was, so freeing the window or leaving the screen does not lose the place. */
function loadLast(): Last {
  try {
    const v: unknown = JSON.parse(window.localStorage.getItem(LAST) ?? "null");
    if (v && typeof v === "object") {
      const { community, channel } = v as Partial<Last>;
      return { community: typeof community === "number" ? community : null, channel: typeof channel === "number" ? channel : null };
    }
  } catch {
    // A broken value only loses the place.
  }
  return { community: null, channel: null };
}

export type OpenDialog = "new" | "community" | "newChannel" | "editChannel" | "newVoice" | { voice: number } | null;

/** Communities take the whole window, like the chat: groups and channels, messages, members. */
export function CommunityScreen() {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { communities, communityInvites, inboxError, refreshUnread, setView } = useLauncher();
  const [wanted, setWanted] = useState<Last>(loadLast);
  const [dialog, setDialog] = useState<OpenDialog>(null);
  const { voice } = useCall();
  /** A channel just deleted: its buttons are still on screen until the community is read again. */
  const [deleted, setDeleted] = useState<{ id: number; voice: boolean } | null>(null);
  const [members, setMembers] = useState(() => window.innerWidth >= ROOMY);
  const [sentTick, setSentTick] = useState(0);
  const uploads = useUploads(() => setSentTick((n) => n + 1));

  const communityId = communities ? pickCommunity(communities, wanted.community) : null;
  const { detail, error, refresh } = useCommunity(communityId);
  const channelId = detail ? pickChannel(detail, wanted.channel) : null;
  const channel = detail?.channels.find((c) => c.id === channelId) ?? null;

  const select = useCallback((community: number, channel: number | null = null) => {
    setWanted({ community, channel });
    window.localStorage.setItem(LAST, JSON.stringify({ community, channel }));
  }, []);

  // Read what is new as soon as the screen opens, and give back downloaded files on the way out.
  useEffect(() => { refreshUnread(); }, [refreshUnread]);
  useEffect(() => clearAttachments, []);
  // Entering or leaving a voice channel changes who is listed under it.
  useEffect(() => { refresh(); }, [voice.id, refresh]);
  // Once it is gone, the focus goes to a neighbour that stays (or to "add voice channel").
  useEffect(() => {
    if (!deleted || !detail) return;
    if ((deleted.voice ? (detail.voice ?? []) : detail.channels).some((c) => c.id === deleted.id)) return;
    setDeleted(null);
    document.querySelector<HTMLElement>(deleted.voice ? ".comm-voice .comm-channel, .comm-add-voice" : '.comm-channel[data-on="true"]')?.focus();
  }, [deleted, detail]);
  // Expelled or deleted by its owner: the inbox says what is left.
  useEffect(() => { if (error?.code === "not_found") refreshUnread(); }, [error, refreshUnread]);

  const leaveScreen = useCallback(() => {
    setView("play");
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-nav="communities"]')?.focus());
  }, [setView]);

  // Escape goes back, unless it is closing a picker, a dialog or a recording.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector('[role="dialog"], [data-pop], .composer-rec')) leaveScreen();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [leaveScreen]);

  /** After any change: the list, the open community and, when something was created, go to it. */
  const changed = (go?: { community: number; channel?: number | null }) => {
    if (go) select(go.community, go.channel ?? null);
    refreshUnread();
    refresh();
  };

  const editedVoice = dialog && typeof dialog === "object" ? detail?.voice?.find((v) => v.id === dialog.voice) : undefined;

  return (
    <main className="chat comm" id="main" data-members={(members && !!detail) || undefined}>
      <Rail detail={detail} selected={communityId} channel={channelId} onSelect={select} onBack={leaveScreen} onDialog={setDialog} onChanged={changed} />

      {detail && channel ? (
        <ChannelPane
          key={channel.id}
          detail={detail}
          channel={channel}
          uploads={uploads}
          sentTick={sentTick}
          membersOpen={members}
          onMembers={() => setMembers((m) => !m)}
          onDialog={setDialog}
          onRead={refresh}
        />
      ) : (
        <section className="conv">
          <div className="conv-blank">
            {communities === null || (communityId !== null && !detail) ? (
              error || (communities === null && inboxError) ? (
                <>
                  <h2>{t("Communities did not load", "No se pudieron cargar las comunidades")}</h2>
                  <p role="alert">{communityError(language, (error ?? inboxError)!.code, (error ?? inboxError)!.message)}</p>
                  <Button variant="primary" onClick={() => changed()}>{t("Try again", "Reintentar")}</Button>
                </>
              ) : (
                <p role="status">{t("Loading…", "Cargando…")}</p>
              )
            ) : (
              <>
                <h2>{t("A place for your group", "Un lugar para tu grupo")}</h2>
                <p>{communityInvites.length
                  ? t("Accept an invitation on the left, or create your own community.", "Aceptá una invitación de la izquierda o creá tu propia comunidad.")
                  : t("Create a community, add channels and invite your friends.", "Creá una comunidad, armá canales e invitá a tus amigos.")}</p>
                {/* Takes the focus: deleting the last community leaves nowhere else to put it. */}
                <Button variant="primary" autoFocus onClick={() => setDialog("new")}>{t("Create community", "Crear comunidad")}</Button>
              </>
            )}
          </div>
        </section>
      )}

      {members && detail && <Members detail={detail} onClose={() => setMembers(false)} onChanged={changed} />}

      {dialog === "new" && <NewCommunityDialog onClose={() => setDialog(null)} onChanged={changed} />}
      {dialog === "community" && detail && <CommunityDialog detail={detail} onClose={() => setDialog(null)} onChanged={changed} />}
      {dialog === "newChannel" && detail && <ChannelDialog community={detail.id} onClose={() => setDialog(null)} onChanged={changed} />}
      {dialog === "newVoice" && detail && <ChannelDialog voice community={detail.id} onClose={() => setDialog(null)} onChanged={changed} />}
      {editedVoice && detail && <ChannelDialog voice community={detail.id} channel={editedVoice} onClose={() => setDialog(null)} onChanged={changed} onDeleted={(id) => setDeleted({ id, voice: true })} />}
      {dialog === "editChannel" && detail && channel && <ChannelDialog community={detail.id} channel={channel} last={detail.channels.length === 1} onClose={() => setDialog(null)} onChanged={changed} onDeleted={(id) => setDeleted({ id, voice: false })} />}
    </main>
  );
}
