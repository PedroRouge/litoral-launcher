import { useCallback, useRef, useState } from "react";
import { chatError } from "../../lib/chatText";
import { useLauncher } from "../../hooks/useLauncher";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { ChatUpload } from "../../lib/types";

export interface Upload {
  key: number;
  file: ChatUpload;
  sent: number;
  total: number;
  error: string | null;
}

/** Files on their way. Kept above the conversation so switching friends does not lose them. */
export function useUploads(onDone: () => void) {
  const { notify } = useLauncher();
  const { language } = useLanguage();
  const [uploads, setUploads] = useState<Upload[]>([]);
  const bytes = useRef(new Map<number, Uint8Array>());
  const nextKey = useRef(0);
  const done = useRef(onDone);
  done.current = onDone;

  const patch = (key: number, p: Partial<Upload>) => setUploads((all) => all.map((u) => (u.key === key ? { ...u, ...p } : u)));
  const discard = useCallback((key: number) => {
    bytes.current.delete(key);
    setUploads((all) => all.filter((u) => u.key !== key));
  }, []);

  const run = async (key: number, file: ChatUpload) => {
    const data = bytes.current.get(key);
    if (!data) return;
    patch(key, { error: null, sent: 0 });
    try {
      await ipc.chatUpload(file, data, (sent) => patch(key, { sent }));
      discard(key);
      done.current();
    } catch (e) {
      const err = toAppError(e);
      const text = chatError(language, err.code, err.message);
      patch(key, { error: text });
      notify(tx(language, `${file.name} was not sent. ${text}`, `No se envió ${file.name}. ${text}`), "err");
    }
  };

  const start = (file: ChatUpload, data: Uint8Array) => {
    const key = ++nextKey.current;
    bytes.current.set(key, data);
    setUploads((all) => [...all, { key, file, sent: 0, total: data.length, error: null }]);
    void run(key, file);
  };

  return { uploads, start, retry: (u: Upload) => void run(u.key, u.file), discard };
}
