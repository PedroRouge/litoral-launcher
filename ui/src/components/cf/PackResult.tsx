import { AlertIcon, CheckIcon } from "../glass/Icons";
import { tx, useLanguage } from "../../lib/language";
import type { BlockedFile, FailedFile } from "../../lib/types";

/** Failed and blocked outcomes shared by mod installs and pack installs. */
export function Problems({ failed, blocked, unresolved = [] }: { failed: FailedFile[]; blocked: BlockedFile[]; unresolved?: number[] }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  return (
    <>
      {unresolved.length > 0 && (
        <div className="notice notice-warn" role="status">
          <AlertIcon width={16} height={16} />
          <p>
            {t(
              `Required dependencies that could not be resolved: ${unresolved.length} (project ${unresolved.join(", ")}). The mod may not load without them.`,
              `Dependencias obligatorias que no se pudieron resolver: ${unresolved.length} (proyecto ${unresolved.join(", ")}). El mod puede no cargar sin ellas.`,
            )}
          </p>
        </div>
      )}
      {failed.length > 0 && (
        <div className="notice notice-err" role="alert">
          <AlertIcon width={16} height={16} />
          <div>
            <p>{t(`Files that failed to download: ${failed.length}`, `Archivos que no se pudieron descargar: ${failed.length}`)}</p>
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
            {t(
              `Files that need a manual download: ${blocked.length}. Their authors do not allow third-party launchers to fetch them.`,
              `Archivos que hay que descargar a mano: ${blocked.length}. Sus autores no permiten que otros launchers los bajen.`,
            )}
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
