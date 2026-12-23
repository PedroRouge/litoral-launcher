import { useCallback, useEffect, useRef, useState } from "react";
import { MAX_RECORD_SECONDS } from "../../lib/chat";

export interface Recording {
  data: ArrayBuffer;
  mime: string;
  name: string;
  durationMs: number;
}

/** Voice notes from the microphone. `onReady` gets the finished one; cancelling gets nothing. */
export function useRecorder(onReady: (r: Recording) => void, onError: (code: "mic_denied" | "mic_missing") => void) {
  const [seconds, setSeconds] = useState<number | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const keep = useRef(false);
  const timer = useRef(0);
  const asking = useRef(false);
  const alive = useRef(true);
  const callbacks = useRef({ onReady, onError });
  callbacks.current = { onReady, onError };

  const finish = useCallback((save: boolean) => {
    keep.current = save;
    window.clearInterval(timer.current);
    if (recorder.current?.state === "recording") recorder.current.stop();
  }, []);

  const start = useCallback(async () => {
    if (asking.current || recorder.current?.state === "recording") return;
    asking.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const release = () => stream.getTracks().forEach((t) => t.stop());
      if (!alive.current) return release();
      const rec = new MediaRecorder(stream, { mimeType: "audio/webm", audioBitsPerSecond: 32_000 });
      const chunks: Blob[] = [];
      const began = Date.now();
      rec.ondataavailable = (e) => chunks.push(e.data);
      rec.onstop = () => {
        release();
        setSeconds(null);
        if (!keep.current) return;
        const durationMs = Date.now() - began;
        void new Blob(chunks, { type: "audio/webm" }).arrayBuffer().then((data) => callbacks.current.onReady({ data, mime: "audio/webm", name: `audio-${new Date(began).toISOString().slice(0, 19).replace(/[T:]/g, "-")}.webm`, durationMs }));
      };
      recorder.current = rec;
      rec.start();
      setSeconds(0);
      timer.current = window.setInterval(() => {
        const s = (Date.now() - began) / 1000;
        setSeconds(s);
        if (s >= MAX_RECORD_SECONDS) finish(true);
      }, 250);
    } catch (e) {
      callbacks.current.onError(e instanceof DOMException && e.name === "NotFoundError" ? "mic_missing" : "mic_denied");
    } finally {
      asking.current = false;
    }
  }, [finish]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      finish(false);
    };
  }, [finish]);

  return { seconds, start, stop: () => finish(true), cancel: () => finish(false) };
}
