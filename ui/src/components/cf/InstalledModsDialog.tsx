import { useEffect, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { LOADER_LABEL } from "../../lib/format";
import { ipc, toAppError } from "../../lib/ipc";
import type { Instance, InstalledMod } from "../../lib/types";
import { Button, Dialog } from "../glass/Glass";
import { AlertIcon, TrashIcon } from "../glass/Icons";

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; list: InstalledMod[] };

export function InstalledModsDialog({ inst, onClose }: { inst: Instance; onClose: () => void }) {
  const { gameBusy, refreshInstances, notify } = useLauncher();
  const [state, setState] = useState<State>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [confirm, setConfirm] = useState<number | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const [rowErr, setRowErr] = useState<string | null>(null);
  const running = gameBusy(inst.id);

  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    ipc.cfListInstalledMods(inst.id).then(
      (list) => alive && setState({ status: "ready", list }),
      (e) => alive && setState({ status: "error", message: toAppError(e).message }),
    );
    return () => {
      alive = false;
    };
  }, [inst.id, attempt]);

  const remove = async (m: InstalledMod) => {
    setRemoving(m.projectId);
    setRowErr(null);
    try {
      await ipc.cfRemoveMod(inst.id, m.projectId);
      setState((s) => (s.status === "ready" ? { status: "ready", list: s.list.filter((x) => x.projectId !== m.projectId) } : s));
      setConfirm(null);
      void refreshInstances().catch(() => undefined);
      notify(`${m.projectName} removed`);
    } catch (e) {
      setRowErr(`Could not remove ${m.projectName}. ${toAppError(e).message}`);
    } finally {
      setRemoving(null);
    }
  };

  return (
    <Dialog
      wide
      title="Installed mods"
      onClose={onClose}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <p className="dialog-text imod-sub">
        <b title={inst.name}>{inst.name}</b> &middot; {inst.mcVersion} &middot; {LOADER_LABEL[inst.loader]}
      </p>
      {running && (
        <div className="notice notice-warn" role="status">
          <AlertIcon width={16} height={16} />
          <p>The game is running. Stop it before removing mods.</p>
        </div>
      )}
      {state.status === "loading" && (
        <div className="imod-list" aria-busy="true" aria-label="Loading installed mods">
          {[0, 1, 2, 3].map((n) => <div key={n} className="imod skel-row" />)}
        </div>
      )}
      {state.status === "error" && (
        <div className="notice notice-err" role="alert">
          <AlertIcon width={16} height={16} />
          <p>
            {state.message}{" "}
            <button type="button" className="link" onClick={() => setAttempt((n) => n + 1)}>Retry</button>
          </p>
        </div>
      )}
      {state.status === "ready" && state.list.length === 0 && (
        <p className="imod-empty">No mods installed through CurseForge yet. Browse the Mods tab to add some.</p>
      )}
      {state.status === "ready" && state.list.length > 0 && (
        <ul className="imod-list" aria-label="Installed mods">
          {state.list.map((m) => (
            <li key={`${m.projectId}-${m.fileId}`} className="imod">
              {confirm === m.projectId ? (
                <>
                  <span className="imod-text">
                    <strong>Remove {m.projectName}?</strong>
                    <small>Mods that depend on it may stop loading.</small>
                  </span>
                  <span className="imod-actions">
                    <Button onClick={() => setConfirm(null)} disabled={removing === m.projectId}>Cancel</Button>
                    <Button variant="danger" disabled={removing === m.projectId || running} onClick={() => void remove(m)}>
                      {removing === m.projectId ? "Removing" : "Remove"}
                    </Button>
                  </span>
                </>
              ) : (
                <>
                  <span className="imod-text">
                    <strong title={m.projectName}>{m.projectName}</strong>
                    <small title={m.fileName}>{m.fileName}</small>
                  </span>
                  {m.autoDependency && <span className="tag-pill" data-kind="dep">Dependency</span>}
                  {m.folder !== "mods" && <span className="tag-pill" data-kind="dep">{m.folder}</span>}
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Remove ${m.projectName}`}
                    disabled={running}
                    onClick={() => { setRowErr(null); setConfirm(m.projectId); }}
                  >
                    <TrashIcon width={16} height={16} />
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {rowErr && <p className="form-err dialog-err" role="alert">{rowErr}</p>}
    </Dialog>
  );
}
