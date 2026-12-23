/** Everyone in the call, me first, with what each tile and chip needs. */
import { useCall } from "../../hooks/useCall";
import { useLauncher } from "../../hooks/useLauncher";
import { ME } from "../../lib/callAudio";
import type { PeerView } from "../../lib/callEngine";
import { peerStatus } from "../../lib/callText";
import { findSkin } from "../../lib/friendSkin";
import { tx, useLanguage } from "../../lib/language";

export interface Person {
  key: string;
  name: string;
  me: boolean;
  skin: string | null;
  state: PeerView["state"];
  status: string;
  talking: boolean;
  muted: boolean;
  deafened: boolean;
}

export function useCallPeople(): Person[] {
  const { language } = useLanguage();
  const { call, talking } = useCall();
  const { litoral, litoralSkin, friends } = useLauncher();
  const mine: PeerView = { username: litoral?.name ?? tx(language, "Me", "Yo"), state: "connected", muted: call.muted || call.deafened, deafened: call.deafened };
  const person = (m: PeerView, me: boolean): Person => ({
    key: me ? "me" : m.username,
    name: m.username,
    me,
    skin: me ? litoralSkin : findSkin(friends, m.username),
    state: m.state,
    status: peerStatus(language, m),
    talking: talking.has(me ? ME : m.username),
    muted: m.muted,
    deafened: m.deafened,
  });
  const others = call.members.map((m) => person(m, false));
  // While it rings, only the caller's face matters.
  return call.phase === "incoming" ? others : [person(mine, true), ...others];
}
