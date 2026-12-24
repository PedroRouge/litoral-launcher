import { useEffect, useState } from "react";
import { ipc, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import type { InstallProgress, ServerInfo, SoftwareUpdate } from "../../lib/types";
import { InstallBar } from "../cf/InstallBar";
import { Button, Dialog, Field } from "../glass/Glass";
import { BuildNote, SOFTWARE_LABEL, useSoftwareBuild, useSoftwareVersions } from "./software";

const parts = (v: string) => v.split(".").map(Number);
/** True when `a` is the same Minecraft as `b` or a later one. */
function notOlder(a: string, b: string): boolean {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

export function SoftwareUpdateDialog({ s, onClose, onChanged }: { s: ServerInfo; onClose: () => void; onChanged: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const software = s.software ?? "vanilla";
  const [version, setVersion] = useState(s.mcVersion);
  const [allow, setAllow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<SoftwareUpdate | null>(null);
  const [progress, setProgress] = useState<InstallProgress | null>(null);
  const [versions, retryVersions] = useSoftwareVersions(software);
  const [build, retryBuild] = useSoftwareBuild(software, version);
  useEffect(() => ipc.onInstallProgress((p) => p.instanceId === `server:${s.id}` && setProgress(p)), [s.id]);

  const offered = versions.status === "ready" ? versions.value.filter((v) => notOlder(v, s.mcVersion)) : [];
  if (!offered.includes(s.mcVersion)) offered.push(s.mcVersion);
  const live = s.status !== "stopped";
  const current = build.status === "ready" && version === s.mcVersion && (s.softwareBuild ?? 0) >= build.value.build;
  const blocked = live || busy || build.status !== "ready" || current || (!build.value.stable && !allow);

  const update = async () => {
    setBusy(true);
    setError(null);
    setProgress(null);
    try {
      setDone(await ipc.serverSoftwareUpdate(s.id, version, allow));
      onChanged();
    } catch (e) {
      setError(toAppError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={t(`Update ${s.name}`, `Actualizar ${s.name}`)}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{busy ? t("Continue in background", "Seguir en segundo plano") : done ? t("Close", "Cerrar") : t("Cancel", "Cancelar")}</Button>
          {!done && <Button variant="primary" disabled={blocked} onClick={() => void update()}>{busy ? t("Updating", "Actualizando") : t(`Update ${SOFTWARE_LABEL[software]}`, `Actualizar ${SOFTWARE_LABEL[software]}`)}</Button>}
        </>
      }
    >
      {done ? (
        <p className="notice notice-ok" role="status">
          {done.updated
            ? t(`Now on Minecraft ${done.toVersion}, build ${done.toBuild}. Worlds copied before the change: ${done.backups}.`, `Quedó en Minecraft ${done.toVersion}, compilación ${done.toBuild}. Mundos copiados antes del cambio: ${done.backups}.`)
            : t("It already had the newest build.", "Ya tenía la última versión.")}
        </p>
      ) : (
        <div className="form">
          <p className="dialog-text">{t(`Today: Minecraft ${s.mcVersion}, ${SOFTWARE_LABEL[software]} build ${s.softwareBuild ?? "?"}. The worlds are copied before changing anything.`, `Hoy: Minecraft ${s.mcVersion}, ${SOFTWARE_LABEL[software]} compilación ${s.softwareBuild ?? "?"}. Antes de cambiar nada se copian los mundos.`)}</p>
          {live && <p className="notice notice-warn" role="status">{t("Stop the server first.", "Primero detené el servidor.")}</p>}
          <Field label={t("Minecraft version", "Versión de Minecraft")}>
            <select className="input" value={version} disabled={busy || versions.status !== "ready"} aria-label={t("Minecraft version", "Versión de Minecraft")} onChange={(e) => { setVersion(e.target.value); setAllow(false); setError(null); }}>
              {offered.map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
            {versions.status === "error" && <p className="field-hint field-hint-err" role="alert">{versions.message} <button type="button" className="link" onClick={retryVersions}>{t("Try again", "Reintentar")}</button></p>}
          </Field>
          {current
            ? <p className="field-hint" role="status">{t("This is already the newest build for that version.", "Ya tenés la última compilación de esa versión.")}</p>
            : <BuildNote build={build} allow={allow} onAllow={setAllow} onRetry={retryBuild} disabled={busy} />}
          {busy && <InstallBar progress={progress} />}
          {error && <p className="form-err" role="alert">{error}</p>}
        </div>
      )}
    </Dialog>
  );
}
