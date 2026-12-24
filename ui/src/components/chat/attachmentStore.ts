/** Attachments already downloaded, so scrolling back and forth does not ask the server again. */
import { useCallback, useEffect, useState } from "react";
import { ipc, toAppError } from "../../lib/ipc";
import type { AppError } from "../../lib/ipc";
import type { ChatAttachment } from "../../lib/types";

export interface LoadedFile {
  url: string;
  data: ArrayBuffer;
}

const MAX_CACHED_BYTES = 32 * 1024 * 1024;
const cache = new Map<number, { file: Promise<LoadedFile>; size: number }>();

function trim() {
  let total = [...cache.values()].reduce((n, e) => n + e.size, 0);
  for (const [id, entry] of cache) {
    if (total <= MAX_CACHED_BYTES || cache.size <= 1) return;
    cache.delete(id);
    total -= entry.size;
    void entry.file.then((f) => URL.revokeObjectURL(f.url), () => undefined);
  }
}

/** Leaving the chat gives back every downloaded file. */
export function clearAttachments() {
  for (const entry of cache.values()) void entry.file.then((f) => URL.revokeObjectURL(f.url), () => undefined);
  cache.clear();
}

export function loadAttachment(a: ChatAttachment): Promise<LoadedFile> {
  const hit = cache.get(a.id);
  if (hit) {
    // Most recently used goes last.
    cache.delete(a.id);
    cache.set(a.id, hit);
    return hit.file;
  }
  const file = ipc.chatFile(a.id).then((data) => ({ data, url: URL.createObjectURL(new Blob([data], { type: a.mime })) }));
  cache.set(a.id, { file, size: a.size });
  file.catch(() => cache.delete(a.id));
  trim();
  return file;
}

/** Loads when `wanted` turns true; `retry` asks again after a failure. */
export function useAttachment(a: ChatAttachment, wanted: boolean) {
  const [file, setFile] = useState<LoadedFile | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!wanted) return;
    let alive = true;
    setError(null);
    loadAttachment(a).then((f) => alive && setFile(f), (e) => alive && setError(toAppError(e)));
    return () => { alive = false; };
  }, [a.id, wanted, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { file, error, retry };
}
