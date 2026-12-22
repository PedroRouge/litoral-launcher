import { AlertIcon, CheckIcon } from "../glass/Icons";
import type { BlockedFile, FailedFile } from "../../lib/types";

/** Failed and blocked outcomes shared by mod installs and pack installs. */
export function Problems({ failed, blocked, unresolved = [] }: { failed: FailedFile[]; blocked: BlockedFile[]; unresolved?: number[] }) {
  return (
    <>
      {unresolved.length > 0 && (
        <div className="notice notice-warn" role="status">
          <AlertIcon width={16} height={16} />
          <p>
            {unresolved.length === 1 ? "A required dependency" : `${unresolved.length} required dependencies`} could not be resolved
            (project {unresolved.join(", ")}). The mod may not load until you add {unresolved.length === 1 ? "it" : "them"}.
          </p>
        </div>
      )}
      {failed.length > 0 && (
        <div className="notice notice-err" role="alert">
          <AlertIcon width={16} height={16} />
          <div>
            <p>{failed.length === 1 ? "1 file failed to download" : `${failed.length} files failed to download`}</p>
            <ul className="plain-list">
              {failed.map((f) => (
                <li key={`${f.projectId}-${f.fileId}`}><b>{f.name}</b> <span>{f.reason}</span></li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {blocked.length > 0 && (
        <div className="notice notice-warn" role="status">
          <AlertIcon width={16} height={16} />
          <p>
            {blocked.length === 1 ? "1 file needs" : `${blocked.length} files need`} a manual download. Their authors do not allow
            third-party launchers to fetch them.
          </p>
        </div>
      )}
    </>
  );
}

export function Done({ children }: { children: string }) {
  return (
    <div className="notice notice-ok" role="status">
      <CheckIcon width={16} height={16} />
      <p>{children}</p>
    </div>
  );
}
