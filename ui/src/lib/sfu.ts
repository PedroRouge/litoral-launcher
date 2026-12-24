/**
 * The relay side of a call (LiveKit), used only when players cannot connect directly. Loaded on demand,
 * so nobody pays for the library until then.
 */
import type { SfuConnect } from "./callEngine";

export const connectSfu: SfuConnect<MediaStreamTrack, MediaStream> = async (pass, track, events) => {
  const { Room, RoomEvent, Track } = await import("livekit-client");
  const room = new Room();
  let closing = false;
  let current = track;
  let mine = { muted: false, deafened: false };
  const announce = () => {
    const data = new TextEncoder().encode(JSON.stringify(mine));
    void room.localParticipant.publishData(data, { reliable: true }).catch(() => undefined);
  };

  room
    .on(RoomEvent.TrackSubscribed, (remote, _publication, participant) => {
      if (remote.kind === Track.Kind.Audio) events.remote(participant.identity, new MediaStream([remote.mediaStreamTrack]));
    })
    .on(RoomEvent.TrackUnsubscribed, (remote, _publication, participant) => {
      if (remote.kind === Track.Kind.Audio) events.remote(participant.identity, null);
    })
    .on(RoomEvent.ParticipantConnected, () => events.changed())
    .on(RoomEvent.ParticipantDisconnected, () => events.changed())
    .on(RoomEvent.DataReceived, (data, participant) => {
      if (!participant) return;
      try {
        const v: unknown = JSON.parse(new TextDecoder().decode(data));
        if (v && typeof v === "object") events.flags(participant.identity, "muted" in v && v.muted === true, "deafened" in v && v.deafened === true);
      } catch {
        /* not ours */
      }
    })
    .on(RoomEvent.Disconnected, () => {
      if (!closing) events.closed();
    });

  const publish = () => room.localParticipant.publishTrack(current, { source: Track.Source.Microphone });
  // `false`: the microphone belongs to the call engine, leaving must not stop it.
  const close = () => {
    closing = true;
    void room.disconnect(false);
  };
  try {
    await room.connect(pass.url, pass.token);
    await publish();
  } catch (e) {
    close();
    throw e;
  }

  return {
    names: () => [...room.remoteParticipants.values()].map((p) => p.identity),
    async setTrack(next) {
      await room.localParticipant.unpublishTrack(current, false);
      current = next;
      await publish();
    },
    tell(muted, deafened) {
      mine = { muted, deafened };
      announce();
    },
    close,
  };
};
