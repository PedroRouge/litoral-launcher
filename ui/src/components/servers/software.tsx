import { useEffect, useState } from "react";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { ServerSoftware, SoftwareBuild } from "../../lib/types";

export const SOFTWARE_LABEL: Record<ServerSoftware, string> = { vanilla: "Vanilla", paper: "Paper", purpur: "Purpur" };

export const runsPlugins = (s?: ServerSoftware): s is "paper" | "purpur" => s === "paper" || s === "purpur";

export type Loaded<T> = { status: "idle" } | { status: "loading" } | { status: "error"; message: string } | { status: "ready"; value: T };

/** Asks again when `key` changes; a null key asks nothing. Late answers are dropped. */
function useLoaded<T>(key: string | null, load: () => Promise<T>): [Loaded<T>, () => void] {
  const [state, setState] = useState<{ key: string | null; data: Loaded<T> }>({ key, data: { status: key ? "loading" : "idle" } });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!key) return setState({ key, data: { status: "idle" } });
    let alive = true;
    setState({ key, data: { status: "loading" } });
    load().then(
      (value) => alive && setState({ key, data: { status: "ready", value } }),
      (e) => alive && setState({ key, data: { status: "error", message: toAppError(e).message } }),
    );
    return () => { alive = false; };
    // `key` says everything `load` depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);
  // Never hand out the answer of the previous key.
  const data: Loaded<T> = state.key === key ? state.data : { status: "loading" };
  return [data, () => setAttempt((n) => n + 1)];
}

export function useSoftwareVersions(software: ServerSoftware) {
  return useLoaded(software === "vanilla" ? null : software, () => ipc.serverSoftwareVersions(software));
}

export function useSoftwareBuild(software: ServerSoftware, mcVersion: string) {
  return useLoaded<SoftwareBuild>(software === "vanilla" || !mcVersion ? null : `${software} ${mcVersion}`, () => ipc.serverSoftwareBuild(software, mcVersion));
}

/** Which build would be installed, and the permission an unstable one needs. */
export function BuildNote({ build, allow, onAllow, onRetry, disabled }: {
  build: Loaded<SoftwareBuild>; allow: boolean; onAllow: (v: boolean) => void; onRetry: () => void; disabled?: boolean;
}) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  if (build.status === "idle") return null;
  if (build.status === "loading") return <p className="field-hint" role="status">{t("Looking for the latest build…", "Buscando la última versión…")}</p>;
  if (build.status === "error") {
    return (
      <p className="field-hint field-hint-err" role="alert">
        {build.message} <button type="button" className="link" onClick={onRetry}>{t("Try again", "Reintentar")}</button>
      </p>
    );
  }
  const b = build.value;
  if (b.stable) return <p className="field-hint" role="status">{t(`${SOFTWARE_LABEL[b.software]} build ${b.build}, ${b.channel}.`, `${SOFTWARE_LABEL[b.software]}, compilación ${b.build}, estable.`)}</p>;
  return (
    <div className="notice notice-warn">
      <label className="check-row">
        <input type="checkbox" checked={allow} disabled={disabled} onChange={(e) => onAllow(e.target.checked)} />
        <span>
          {t(`Use the ${b.channel} build ${b.build}`, `Usar la compilación ${b.build} (${b.channel})`)}
          <small className="check-help">{t("Minecraft " + b.mcVersion + " has no stable build yet. It can fail or damage the world: keep copies.", "Minecraft " + b.mcVersion + " todavía no tiene una versión estable. Puede fallar o dañar el mundo: guardá copias.")}</small>
        </span>
      </label>
    </div>
  );
}
