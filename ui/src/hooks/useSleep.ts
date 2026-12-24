/** The page's side of `sleep.rs`: says whether it can be freed, and returns to the same screen afterwards. */
import { useEffect, useRef } from "react";
import { hasDrafts } from "../lib/drafts";
import { outbox } from "../lib/outbox";
import { ipc, ipcPending } from "../lib/ipc";
import { useCall } from "./useCall";
import { useLauncher } from "./useLauncher";
import type { View } from "./useLauncher";
import { useUpdater } from "./useUpdater";

/** Things on screen that exist only here: an open dialog, a recording, a picked file, typed text. */
const OPEN_WORK = '[role="dialog"], [role="alertdialog"], .composer-rec, .cfile';
const TYPED = ".welcome input, .friends-add input, .srv-cmd input";

const unsavedOnPage = (): boolean =>
  document.querySelector(OPEN_WORK) !== null ||
  Array.from(document.querySelectorAll<HTMLInputElement>(TYPED)).some((el) => el.value.trim() !== "") ||
  hasDrafts() || outbox.hasUnsent();

const VIEWS: readonly View[] = ["play", "instances", "mods", "friends", "communities", "servers", "settings", "console", "chat"];
const isView = (v: string): v is View => (VIEWS as readonly string[]).includes(v);

export function useSleep(): void {
  const { view, setView, chatPeer, openChat, selectedId, select, job, queued, launch } = useLauncher();
  const { call, voice } = useCall();
  const { state: update } = useUpdater();
  const latest = useRef({ view, chatPeer, selectedId, busy: false });
  latest.current = {
    view,
    chatPeer,
    selectedId,
    busy:
      call.phase !== "idle" ||
      voice.phase !== "idle" ||
      job !== null ||
      queued.length > 0 ||
      (launch.phase !== "idle" && launch.phase !== "running") ||
      update.kind === "downloading" ||
      update.kind === "restarting",
  };

  useEffect(() => {
    ipc.uiRestore().then(
      (s) => {
        if (!s) return;
        if (s.selectedId) select(s.selectedId);
        if (s.view === "chat" && s.chatPeer) openChat(s.chatPeer);
        else if (isView(s.view)) setView(s.view);
      },
      // Nothing to restore is not worth telling the player: the launcher opens on Play.
      () => undefined,
    );
  }, [select, openChat, setView]);

  useEffect(
    () =>
      ipc.onSleepRequest(() => {
        const { busy, ...snapshot } = latest.current;
        if (busy || ipcPending() > 0 || unsavedOnPage()) return;
        // Refused or failed: the window simply stays, and it is asked again.
        ipc.uiSleep(snapshot).catch(() => undefined);
      }),
    [],
  );

  // Out of sight, nothing needs to move or be painted.
  useEffect(() => ipc.onWindowAway((away) => document.documentElement.toggleAttribute("data-away", away)), []);
  useEffect(() => {
    const idle = (on: boolean) => () => void document.documentElement.toggleAttribute("data-idle", on);
    const blur = idle(true);
    const focus = idle(false);
    window.addEventListener("blur", blur);
    window.addEventListener("focus", focus);
    return () => {
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
    };
  }, []);
}
