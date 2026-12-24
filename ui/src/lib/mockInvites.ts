/**
 * Browser preview of invitation links.
 * `sessionStorage.mockInvite = "ABCD-EFGH-2345-6789"` (or a `litoral://` link) opens the launcher with it.
 * `sessionStorage.mockInviteState` = `self`, `friends`, `hosting`, `invalid`, `rate`, `full` or `fail`.
 */
import { codeFromText, dashed } from "./inviteCode";
import type { FriendInviteInfo, FriendInviteRedeemed, NewFriendInvite, SentFriendInvite } from "./types";

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);
const state = () => window.sessionStorage.getItem("mockInviteState");

export function createMockInvites(host: { delay: (ms: number) => Promise<void>; befriend: (username: string) => void }) {
  let sent: SentFriendInvite[] = [{ id: 1, createdAt: now() - 3 * DAY, expiresAt: now() + 4 * DAY, usedAt: now() - DAY, usedBy: "Marina_P" }];
  let taken = false;
  let added = false;

  const check = () => {
    if (state() === "invalid") throw new Error("invite_invalid: that invitation does not exist");
    if (state() === "rate") throw new Error("auth_rate_limited: too many attempts, wait a minute and try again");
    if (state() === "fail") throw new Error("auth_server: could not reach the server");
  };

  return {
    friendInviteTake: async (): Promise<string | null> => {
      if (taken) return null;
      taken = true;
      return codeFromText(window.sessionStorage.getItem("mockInvite") ?? "");
    },
    friendInviteCreate: async (days?: number): Promise<NewFriendInvite> => {
      await host.delay(500);
      if (state() === "fail") throw new Error("auth_server: could not reach the server");
      if (sent.filter((i) => !i.usedAt).length >= 10) throw new Error("invite_limit: revoke one first");
      const id = Math.max(0, ...sent.map((i) => i.id)) + 1;
      // Raw like the backend: 16 symbols of A-Z2-9 without 0, 1, I and O; the screen adds the dashes.
      const code = `QRSTUVWX2345678${"ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[id % 32]}`;
      const expiresAt = now() + (days ?? 7) * DAY;
      sent = [{ id, createdAt: now(), expiresAt, usedAt: null, usedBy: null }, ...sent];
      return { id, code, url: `https://litoral-launcher-api.pedrorouge2022.workers.dev/i/${code}`, link: `litoral://invite/${code}`, expiresAt };
    },
    friendInvitesList: async (): Promise<SentFriendInvite[]> => {
      await host.delay(300);
      return structuredClone(sent);
    },
    friendInviteRevoke: async (id: number): Promise<void> => {
      await host.delay(300);
      sent = sent.filter((i) => i.id !== id);
    },
    friendInviteLookup: async (code: string): Promise<FriendInviteInfo> => {
      await host.delay(600);
      check();
      if (!codeFromText(code)) throw new Error(`invite_invalid: ${dashed(code)}`);
      const relation = state() === "self" ? "self" : state() === "friends" || added ? "friends" : "none";
      return { inviter: { username: "Sofi_Rivas", skin: null }, hosting: state() === "hosting", relation, used: false, expiresAt: now() + 5 * DAY };
    },
    friendInviteRedeem: async (_code: string): Promise<FriendInviteRedeemed> => {
      await host.delay(700);
      check();
      if (state() === "full") throw new Error("inviter_friend_limit: their list is full");
      added = true;
      host.befriend("Sofi_Rivas");
      return { status: "accepted", username: "Sofi_Rivas", already: false };
    },
  };
}
