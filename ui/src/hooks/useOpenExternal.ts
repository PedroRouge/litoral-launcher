import { useCallback } from "react";
import { ipc, toAppError } from "../lib/ipc";
import { useLauncher } from "./useLauncher";

/** Opens a link through the backend; a refusal or failure shows as a toast in the player's language (never silent). */
export function useOpenExternal(): (url: string) => Promise<boolean> {
  const { notify } = useLauncher();
  return useCallback(async (url: string) => {
    try {
      await ipc.openExternal(url);
      return true;
    } catch (e) {
      // Declining the confirmation dialog is the player's choice, not an error.
      if (toAppError(e).code !== "external_cancelled") notify(toAppError(e).message, "err");
      return false;
    }
  }, [notify]);
}
