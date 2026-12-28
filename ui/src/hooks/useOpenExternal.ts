import { useCallback } from "react";
import { ipc, toAppError } from "../lib/ipc";
import { useLauncher } from "./useLauncher";

/** Opens a link through the backend; a refusal or failure shows as a toast in the player's language (never silent). */
export function useOpenExternal(): (url: string, confirmed?: boolean) => Promise<boolean> {
  const { notify } = useLauncher();
  return useCallback(async (url: string, confirmed?: boolean) => {
    try {
      await ipc.openExternal(url, confirmed);
      return true;
    } catch (e) {
      notify(toAppError(e).message, "err");
      return false;
    }
  }, [notify]);
}
