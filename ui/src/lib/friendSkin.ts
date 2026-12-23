import type { FriendsState } from "./types";

/** A friend's skin by username, for places that only know the name (chat, invitations, pickers). */
export function findSkin(state: FriendsState | null, username: string): string | null {
  const name = username.toLowerCase();
  return state?.friends.find((f) => f.username.toLowerCase() === name)?.skin ?? null;
}
