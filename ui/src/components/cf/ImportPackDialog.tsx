import { useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { ipc, toAppError } from "../../lib/ipc";
import type { ModpackInstallResult } from "../../lib/types";
import { Button, Dialog, Field } from "../glass/Glass";
import { CheckIcon, ImportIcon } from "../glass/Icons";
import { InstallBar } from "./InstallBar";
import { Problems } from "./PackResult";

/** Imports a Modrinth .mrpack or a Litoral .litoralpack into a new instance (no API key needed). */
export function ImportPackDialog({
  path, onClose, onBlocked,
}: { path: string; onClose: () => void; onBlocked: (instanceId: string) => void }) {
  const { install, resetInstall, addPending, refreshInstances, select, setView } = useLauncher();
  const file = path.split(/[\\/]/).pop() ?? path;
  const [name, setName] = useState("");
  const [phase, setPhase] = useState<"form" | "installing" | "done">("form");
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<ModpackInstallResult | null>(null);

  const run = async () => {
    setErr(null);
    resetInstall();
    setPhase("installing");
    try {
      const r = await ipc.importMrpack(path, name.trim() || undefined);
      addPending(r.instance.id, r.blockedFiles);
      await refreshInstances().catch(() => undefined);
      setResult(r);
      setPhase("done");
    } catch (e) {
      setErr(toAppError(e).message);
      setPhase("form");
    }
  };

  const canClose = phase !== "installing";
  return (
    <Dialog
      title="Import file"
      onClose={canClose ? onClose : () => undefined}
      footer={
        <>
          <Button onClick={onClose} disabled={!canClose}>{phase === "done" ? "Close" : "Cancel"}</Button>
          {phase === "done" && result && result.blockedFiles.length > 0 && (
            <Button onClick={() => onBlocked(result.instance.id)}>Manual downloads ({result.blockedFiles.length})</Button>
          )}
          {phase === "done" && result ? (
            <Button variant="primary" onClick={() => { select(result.instance.id); setView("play"); onClose(); }}>Go to instance</Button>
          ) : (
            <Button variant="primary" disabled={phase === "installing"} onClick={() => void run()}>
              <ImportIcon width={16} height={16} /> {phase === "installing" ? "Importing" : err ? "Try again" : "Import"}
            </Button>
          )}
        </>
      }
    >
      {phase !== "done" && (
        <div className="form">
          <Field label="File">
            <code className="pd-file" title={path}>{file}</code>
          </Field>
          <Field label="Instance name" hint="Leave empty to use the pack name.">
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={file.replace(/\.(mrpack|litoralpack)$/i, "")}
              aria-label="Instance name"
              maxLength={32}
              autoComplete="off"
              disabled={phase === "installing"}
            />
          </Field>
          {err && <p className="form-err" role="alert">{err}</p>}
        </div>
      )}
      {phase === "installing" && <InstallBar progress={install} steps />}
      {phase === "done" && result && (
        <div className="pd-result">
          <div className="notice notice-ok" role="status">
            <CheckIcon width={16} height={16} />
            <p>{result.packName} {result.packVersion} is ready as {result.instance.name}: {result.installed} of {result.total} files installed.</p>
          </div>
          <Problems failed={result.failedFiles} blocked={result.blockedFiles} />
        </div>
      )}
    </Dialog>
  );
}
