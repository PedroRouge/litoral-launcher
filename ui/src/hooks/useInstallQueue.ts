import { useCallback, useRef, useState } from "react";

export interface InstallJob {
  id: number;
  title: string;
  /** A new instance (modpack), as opposed to content added to an existing one. */
  pack: boolean;
  instanceId: string | null;
  /** The caller shows a failure itself, so no error toast. */
  quiet?: boolean;
  /** An import of another launcher's instance: its cancel question says "import", not "download". */
  kind?: "import";
}

interface Entry {
  job: InstallJob;
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

/** Runs one job: reports its outcome to the player and returns or throws what `run` did. */
export type Execute = (job: InstallJob, run: () => Promise<unknown>) => Promise<unknown>;

/**
 * Downloads wait their turn: the backend runs one at a time (progress, pause and cancel
 * all refer to "the" install).
 */
export function useInstallQueue(execute: Execute, onDropped: () => Error) {
  const [job, setJob] = useState<InstallJob | null>(null);
  const [queued, setQueued] = useState<InstallJob[]>([]);
  const jobRef = useRef<InstallJob | null>(null);
  const waiting = useRef<Entry[]>([]);
  const nextId = useRef(1);
  const executeRef = useRef(execute);
  executeRef.current = execute;

  const publish = useCallback(() => setQueued(waiting.current.map((e) => e.job)), []);

  const pump = useCallback(() => {
    if (jobRef.current) return;
    const entry = waiting.current.shift();
    publish();
    if (!entry) return;
    jobRef.current = entry.job;
    setJob(entry.job);
    void executeRef
      .current(entry.job, entry.run)
      .then(entry.resolve, entry.reject)
      .finally(() => {
        jobRef.current = null;
        setJob(null);
        pump();
      });
  }, [publish]);

  const enqueue = useCallback(
    <T,>(title: string, pack: boolean, instanceId: string | null, run: () => Promise<T>, quiet?: boolean, kind?: "import"): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        waiting.current.push({
          job: { id: nextId.current++, title, pack, instanceId, quiet, kind },
          run,
          // `execute` hands back exactly what `run` resolved to.
          resolve: (value) => resolve(value as T),
          reject,
        });
        publish();
        pump();
      }),
    [publish, pump],
  );

  const removeQueued = useCallback(
    (match: (job: InstallJob) => boolean) => {
      const dropped = waiting.current.filter((e) => match(e.job));
      if (dropped.length === 0) return;
      waiting.current = waiting.current.filter((e) => !match(e.job));
      publish();
      for (const e of dropped) e.reject(onDropped());
    },
    [publish, onDropped],
  );

  /** A new pack creates its instance midway: the running job learns its id. */
  const bindInstance = useCallback((instanceId: string) => {
    if (!jobRef.current || jobRef.current.instanceId === instanceId) return false;
    jobRef.current = { ...jobRef.current, instanceId };
    setJob(jobRef.current);
    return true;
  }, []);

  return { job, jobRef, queued, enqueue, removeQueued, bindInstance };
}
