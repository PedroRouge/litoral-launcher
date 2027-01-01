import { useServerState } from "../hooks/useServer";
import { featureOn } from "../lib/server";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, FormEvent } from "react";
import { createPortal } from "react-dom";
import { WorldBackups } from "../components/cf/WorldBackups";
import type { BackupSource } from "../components/cf/WorldBackups";
import { Button, Dialog, Field, Segmented, Toggle } from "../components/glass/Glass";
import { PluginsDialog } from "../components/servers/PluginsDialog";
import { ScheduleRow } from "../components/servers/Schedule";
import { SoftwareUpdateDialog } from "../components/servers/SoftwareUpdateDialog";
import { BuildNote, SOFTWARE_LABEL, runsPlugins, useSoftwareBuild, useSoftwareVersions } from "../components/servers/software";
import { ServerPanel } from "../components/cf/ServerPanel";
import { HelpDialog } from "../components/cf/HelpPanel";
import { RamAdvice } from "../components/cf/RamAdvice";
import { InstallBar } from "../components/cf/InstallBar";
import { JobProgress } from "../components/cf/JobProgress";
import { TunnelRelink } from "../components/cf/TunnelRelink";
import { CopyIcon, PlusIcon, TrashIcon } from "../components/glass/Icons";
import { RamSlider } from "../components/glass/RamSlider";
import { useLauncher } from "../hooks/useLauncher";
import { useOpenExternal } from "../hooks/useOpenExternal";
import { useUpdater } from "../hooks/useUpdater";
import { LOADER_LABEL, formatClock, formatGb } from "../lib/format";
import { sharedError } from "../lib/sharedText";
import { isCancelled, FALLBACK_VERSIONS, ipc, toAppError } from "../lib/ipc";
import { tx, useLanguage } from "../lib/language";
import { ramCapMb } from "../lib/ram";
import type { InstallProgress, AccessSaved, ServerAccess, ServerInfo, ServerLog, ServerSoftware, ServerStatus, SyncReport } from "../lib/types";
import { useInlineConfirm } from "../lib/inlineConfirm";

const MAX_LINES = 1500;
// Only loaded when someone opens sharing.
const SharedDialog = lazy(() => import("../components/shared/SharedDialog"));
const SharedChoiceDialog = lazy(() => import("../components/shared/SharedChoiceDialog"));

function legacyCopy(text: string): boolean {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;opacity:0;pointer-events:none";
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return legacyCopy(text);
  }
}

function CreateServerDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (s: ServerInfo) => void }) {
  const { totalRamMb, litoral, instances } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [name, setName] = useState("");
  const [mcVersion, setMcVersion] = useState(FALLBACK_VERSIONS[0] ?? "1.21.1");
  const [releases, setReleases] = useState<string[]>(FALLBACK_VERSIONS);
  const [ramMb, setRamMb] = useState(2048);
  const [litoralOnly, setLitoralOnly] = useState(!!litoral);
  const [eula, setEula] = useState(false);
  // The download this dialog started; it keeps going if the dialog is closed.
  const { runInstall, job, queued } = useLauncher();
  const [title, setTitle] = useState<string | null>(null);
  const busy = title !== null;
  const [err, setErr] = useState<string | null>(null);
  const [instanceId, setInstanceId] = useState("");
  const [software, setSoftware] = useState<ServerSoftware>("vanilla");
  const [experimental, setExperimental] = useState(false);
  const plugin = software !== "vanilla";
  const [versions, retryVersions] = useSoftwareVersions(software);
  const offered = !plugin ? releases : versions.status === "ready" ? versions.value : [];
  const version = !plugin ? mcVersion : offered.includes(mcVersion) ? mcVersion : offered[0] ?? "";
  const [build, retryBuild] = useSoftwareBuild(software, version);
  const buildOk = !plugin || (build.status === "ready" && (build.value.stable || experimental));
  // Paper and Purpur cannot be made from an instance.
  const source = plugin ? null : instances.find((i) => i.id === instanceId) ?? null;
  const modded = !!source && source.loader !== "vanilla";
  const chooseSource = (id: string) => {
    setInstanceId(id);
    const inst = instances.find((i) => i.id === id);
    if (inst) setRamMb(Math.max(inst.ramMb, inst.loader === "vanilla" ? 2048 : 4096));
  };
  const cap = ramCapMb(totalRamMb);

  useEffect(() => {
    let alive = true;
    void ipc.listVersions().then((v) => {
      if (!alive || v.length === 0) return;
      setReleases(v);
      setMcVersion((cur) => (v.includes(cur) ? cur : v[0]!));
    });
    return () => {
      alive = false;
    };
  }, []);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // Installing or waiting in line: the dialog can be closed either way.
  const waiting = !!title && job?.title !== title && queued.some((q) => q.title === title);

  const valid = name.trim().length >= 2 && eula && !busy && buildOk;
  /** What stops the button, in words, so a disabled button is never a mystery. */
  const missing = busy ? null
    : name.trim().length < 2 ? t("Type a name of at least 2 characters.", "Escribí un nombre de al menos 2 letras.")
    : plugin && build.status === "loading" ? t("Looking for the latest build…", "Buscando la última versión…")
    : plugin && build.status === "error" ? t("The latest build could not be read.", "No se pudo leer la última versión.")
    : !buildOk ? t("Allow the experimental build to continue.", "Permití la versión experimental para continuar.")
    : !eula ? t("Accept the Minecraft EULA to continue.", "Aceptá el EULA de Minecraft para continuar.")
    : null;
  const eulaBox = useRef<HTMLInputElement>(null);
  const openLink = useOpenExternal();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    const next = t(`Server ${name.trim()}`, `Servidor ${name.trim()}`);
    const params = { software, allowExperimental: experimental, name: name.trim(), mcVersion: source?.mcVersion ?? version, ramMb: Math.min(ramMb, cap), litoralOnly, acceptEula: eula, instanceId: source?.id ?? null };
    setTitle(next);
    setErr(null);
    try {
      const created = await runInstall(next, false, null, () => ipc.serverCreate(params));
      if (mounted.current) {
        onCreated(created);
        onClose();
      }
    } catch (x) {
      if (!mounted.current) return;
      if (!isCancelled(x)) setErr(toAppError(x).message);
      setTitle(null);
    }
  };

  return (
    <Dialog
      wide
      title={t("New server", "Nuevo servidor")}
      onClose={onClose}
      footer={
        <>
          {missing && (
            <p className="foot-start foot-hint" role="status">
              {missing}
              {!eula && name.trim().length >= 2 && buildOk && <> <button type="button" className="link" onClick={() => eulaBox.current?.focus()}>{t("Go to the EULA", "Ir al EULA")}</button></>}
            </p>
          )}
          <Button onClick={onClose}>{busy ? t("Continue in background", "Seguir en segundo plano") : t("Cancel", "Cancelar")}</Button>
          <Button variant="primary" disabled={!valid} onClick={(e) => void submit(e as unknown as FormEvent)}>
            {waiting ? t("Queued", "En cola") : busy ? (modded ? t("Installing server", "Instalando servidor") : t("Downloading server", "Descargando servidor")) : t("Create server", "Crear servidor")}
          </Button>
        </>
      }
    >
      <form className="form" onSubmit={(e) => void submit(e)}>
        <Field label={t("Name", "Nombre")} hint={name.length >= 30 ? t(`${name.length} of 40 characters.`, `${name.length} de 40 caracteres.`) : t("From 2 to 40 characters.", "De 2 a 40 caracteres.")}>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} autoComplete="off" aria-label={t("Server name", "Nombre del servidor")} disabled={busy} />
        </Field>
        <Field
          label={t("Server software", "Software del servidor")}
          hint={plugin
            ? t("Runs plugins, not mods. It cannot be shared with a friend as a shared server yet; friends can still join through the tunnel.", "Usa plugins, no mods. Todavía no se puede compartir como servidor compartido; tus amigos igual pueden entrar por el túnel.")
            : t("Plain Minecraft, or with the mods of one of your instances.", "Minecraft normal, o con los mods de una de tus instancias.")}
        >
          <Segmented<ServerSoftware>
            label={t("Server software", "Software del servidor")}
            value={software}
            options={(["vanilla", "paper", "purpur"] as const).map((value) => ({ value, label: SOFTWARE_LABEL[value] }))}
            onChange={(v) => { if (!busy) { setSoftware(v); setExperimental(false); setErr(null); } }}
          />
        </Field>
        {!plugin && <Field
          label={t("Mods", "Mods")}
          hint={modded
            ? t("The server gets the same loader, mods and configs as this instance. To join, play with that instance.", "El servidor tendrá el mismo loader, mods y configuración que esta instancia. Para entrar, jugá con esa instancia.")
            : t("A plain server only accepts games without required mods. For a modpack, pick its instance.", "Un servidor sin mods solo admite juegos sin mods obligatorios. Para un modpack, elegí su instancia.")}
        >
          <select className="input" value={instanceId} onChange={(e) => chooseSource(e.target.value)} disabled={busy} aria-label={t("Server mods", "Mods del servidor")}>
            <option value="">{t("No mods (plain Minecraft)", "Sin mods (Minecraft normal)")}</option>
            {instances.map((i) => <option key={i.id} value={i.id}>{`${i.name}, ${i.mcVersion} ${LOADER_LABEL[i.loader]}`}</option>)}
          </select>
        </Field>}
        {!source && (
          <Field label="Minecraft">
            <select className="input" value={version} onChange={(e) => { setMcVersion(e.target.value); setExperimental(false); }} disabled={busy || offered.length === 0} aria-label={t("Minecraft version", "Versión de Minecraft")}>
              {plugin && versions.status === "loading" && <option value="">{t("Loading…", "Cargando…")}</option>}
              {offered.map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
            {plugin && versions.status === "error" && <p className="field-hint field-hint-err" role="alert">{versions.message} <button type="button" className="link" onClick={retryVersions}>{t("Try again", "Reintentar")}</button></p>}
          </Field>
        )}
        {plugin && <BuildNote build={build} allow={experimental} onAllow={setExperimental} onRetry={retryBuild} disabled={busy} />}
        {title && <JobProgress title={title} />}
        <div className="field">
          <RamSlider title={t("Memory", "Memoria")} valueMb={Math.min(ramMb, cap)} totalMb={totalRamMb} disabled={busy} onChange={setRamMb} />
        </div>
        <label className="check-row">
          <input type="checkbox" checked={litoralOnly} disabled={busy} onChange={(e) => setLitoralOnly(e.target.checked)} />
          <span>
            {t("Only Litoral accounts can join (recommended)", "Solo pueden entrar cuentas Litoral (recomendado)")}
            <small className="field-hint" style={{ display: "block" }}>
              {t("Turn it off to let any player in, including offline-mode launchers. Anyone could then use any name.", "Desactivalo para dejar entrar a cualquiera, incluso de launchers sin conexión. Cualquiera podría usar cualquier nombre.")}
            </small>
          </span>
        </label>
        <label className="check-row">
          <input ref={eulaBox} type="checkbox" checked={eula} disabled={busy} onChange={(e) => setEula(e.target.checked)} />
          <span>
            {t("I accept the ", "Acepto el ")}
            <button type="button" className="link" onClick={() => void openLink("https://aka.ms/MinecraftEULA")}>
              Minecraft EULA
            </button>
          </span>
        </label>
        {err && <p className="form-err" role="alert">{err}</p>}
      </form>
    </Dialog>
  );
}

function SyncDialog({ s, onClose, onPick }: { s: ServerInfo; onClose: () => void; onPick: (instanceId: string) => void }) {
  const { instances } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const fits = instances.filter((i) => i.loader === s.loader && i.mcVersion === s.mcVersion);
  const [picked, setPicked] = useState("");
  const id = picked || fits[0]?.id || "";
  return (
    <Dialog
      title={t(`Sync mods of ${s.name}`, `Sincronizar mods de ${s.name}`)}
      onClose={onClose}
      footer={<><Button onClick={onClose}>{t("Cancel", "Cancelar")}</Button><Button variant="primary" disabled={!id} onClick={() => onPick(id)}>{t("Sync mods", "Sincronizar mods")}</Button></>}
    >
      {fits.length === 0 ? (
        <p>{t(`No instance uses ${LOADER_LABEL[s.loader]} on Minecraft ${s.mcVersion}. Create or import one first.`, `Ninguna instancia usa ${LOADER_LABEL[s.loader]} en Minecraft ${s.mcVersion}. Primero creá o importá una.`)}</p>
      ) : (
        <Field label={t("Instance", "Instancia")} hint={t("The server will follow the mods of this instance. Jars you added by hand, worlds and configs stay as they are.", "El servidor va a seguir los mods de esta instancia. Los jars que agregaste a mano, los mundos y las configs quedan como están.")}>
          <select className="input" value={id} onChange={(e) => setPicked(e.target.value)} aria-label={t("Instance", "Instancia")}>
            {fits.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
          </select>
        </Field>
      )}
    </Dialog>
  );
}

const STATUS_LABEL: Record<ServerStatus, [string, string]> = {
  stopped: ["Stopped", "Detenido"],
  preparing: ["Preparing", "Preparando"],
  starting: ["Starting", "Iniciando"],
  running: ["Running", "En marcha"],
  stopping: ["Stopping", "Deteniendo"],
  saving: ["Saving a copy", "Guardando copia"],
  restarting: ["Restarting", "Reiniciando"],
};

function ServerCard({ s, active, onSelect, onAccess, onCopies, onRemoved, onChanged, onError }: {
  s: ServerInfo; active: boolean; onSelect: () => void; onAccess: () => void; onCopies: () => void; onRemoved: () => void; onChanged: () => void; onError: (m: string) => void;
}) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [busy, setBusy] = useState(false);
  // An update is being installed: nothing may start until the launcher comes back.
  const installing = useUpdater().state.kind === "restarting";
  const [confirm, setConfirm] = useState(false);
  const [plugins, setPlugins] = useState(false);
  useInlineConfirm(confirm, () => setConfirm(false));
  const [updating, setUpdating] = useState(false);
  const [helping, setHelping] = useState(false);
  const [sharing, setSharing] = useState(false);
  const sharingOn = featureOn(useServerState().status, "sharing");
  const [choice, setChoice] = useState<{ code: "shared_conflict" | "shared_new_jars"; detail: string } | null>(null);
  const live = s.status !== "stopped";
  // Java or the loader being downloaded before the server can start.
  const [preparing, setPreparing] = useState<InstallProgress | null>(null);
  useEffect(() => {
    if (s.status !== "preparing") return setPreparing(null);
    return ipc.onInstallProgress((p) => {
      if (p.instanceId === `server:${s.id}`) setPreparing(p);
    });
  }, [s.id, s.status]);
  const { instances } = useLauncher();
  const [choosing, setChoosing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [report, setReport] = useState<SyncReport | null>(null);
  const linked = instances.some((i) => i.id === s.sourceInstanceId);
  const sync = async (instanceId: string | null) => {
    setSyncing(true);
    setReport(null);
    try {
      const r = await ipc.serverSyncMods(s.id, instanceId);
      onChanged();
      return r;
    } finally {
      setSyncing(false);
    }
  };
  const start = async () => {
    // Synced here to show what changed. A failure does not stop the start: the console says why.
    if (linked) {
      const r = await sync(null).catch(() => null);
      if (r && r.added.length + r.updated.length + r.removed.length + r.conflicts.length > 0) setReport(r);
    }
    try {
      await ipc.serverStart(s.id);
    } catch (e) {
      const { code, message } = sharedError(language, e);
      if (code === "shared_conflict" || code === "shared_new_jars") return setChoice({ code, detail: toAppError(e).message });
      if (s.sharedId) throw new Error(message);
      throw e;
    }
  };
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      onError(toAppError(e).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="gcard srv" data-active={active || undefined}>
      <div className="gcard-body">
        <div className="gcard-title">
          <strong title={s.name}>{s.name}</strong>
          <span>v{s.mcVersion}{s.loader !== "vanilla" && ` ${LOADER_LABEL[s.loader]}`}{runsPlugins(s.software) && ` ${SOFTWARE_LABEL[s.software]}${s.softwareBuild ? ` build ${s.softwareBuild}` : ""}`} &middot; {formatGb(s.ramMb, language)} &middot; {t("port", "puerto")} {s.port}</span>
          <span>{s.litoralOnly ? t("Litoral accounts only", "Solo cuentas Litoral") : t("Open to any player", "Abierto a cualquier jugador")}</span>
          {s.skippedMods.length > 0 && (
            <span title={s.skippedMods.join("\n")}>{t(`Client-only mods left out: ${s.skippedMods.length}`, `Mods solo de cliente no incluidos: ${s.skippedMods.length}`)}</span>
          )}
        </div>
        <span className="srv-tags">
          {s.sharedId && <span className="tag-pill" data-kind="dep">{t("Shared", "Compartido")}</span>}
          <span className="tag-pill" data-kind={s.status === "running" ? "ok" : "dep"} role="status">{t(...STATUS_LABEL[s.status])}</span>
        </span>
      </div>
      {live && s.consoleLost ? (
        <p className="srv-note field-hint field-hint-err" role="alert">
          {t("The launcher lost this server's console. It is still on, but it can only be force stopped, without saving.", "El launcher perdió la consola de este servidor. Sigue encendido, pero solo se puede forzar el cierre, sin guardar.")}
        </p>
      ) : live && s.resumed && (
        <p className="srv-note field-hint" role="status">
          {t("It stayed on while the launcher was closed. You have control again.", "Siguió encendido mientras el launcher estaba cerrado. Ya lo controlás de nuevo.")}
        </p>
      )}
      <div className="srv-note">
        <RamAdvice quiet kind="server" id={s.id} currentMb={s.ramMb} disabled={live} onApplied={onChanged} />
      </div>
      <label className="check-row srv-note">
        <input
          type="checkbox"
          checked={s.autoRestart}
          disabled={busy}
          onChange={(e) => {
            const enabled = e.target.checked;
            void run(async () => { await ipc.serverSetAutoRestart(s.id, enabled); onChanged(); });
          }}
        />
        <span>{t("Restart if it crashes", "Reiniciar si se cae")}</span>
      </label>
      <label className="srv-note srv-every">
        <span>{t("Automatic world copies", "Copias automáticas del mundo")}</span>
        <select
          className="input"
          value={s.backupHours}
          disabled={busy}
          onChange={(e) => {
            const hours = Number(e.target.value);
            void run(async () => { await ipc.serverSetBackupHours(s.id, hours); onChanged(); });
          }}
        >
          <option value={0}>{t("Off", "Apagadas")}</option>
          {[...new Set([1, 3, 6, 12, 24, s.backupHours])].filter((h) => h > 0).sort((a, b) => a - b).map((h) => (
            <option key={h} value={h}>{h === 1 ? t("Every hour and on stop", "Cada hora y al detenerlo") : t(`Every ${h} hours and on stop`, `Cada ${h} horas y al detenerlo`)}</option>
          ))}
        </select>
      </label>
      <ScheduleRow s={s} />
      {runsPlugins(s.software) && (
        <div className="srv-note srv-line">
          <span>{t("Plugin server. It cannot be shared with friends as a shared server yet.", "Servidor de plugins. Todavía no se puede compartir como servidor compartido.")}</span>
          <Button variant="ghost" onClick={() => setPlugins(true)}>Plugins</Button>
          <Button variant="ghost" onClick={() => setUpdating(true)}>{t("Update", "Actualizar")}</Button>
        </div>
      )}
      {s.status === "running" && !s.consoleLost && <ServerPanel s={s} />}
      {s.pendingMods.length > 0 && (
        <p className="srv-note field-hint field-hint-err" role="alert">
          {s.pendingMods.length === 1
            ? t("Still to download by hand (1): ", "Falta descargar a mano (1): ")
            : t(`Still to download by hand (${s.pendingMods.length}): `, `Faltan descargar a mano (${s.pendingMods.length}): `)}
          {s.pendingMods.join(", ")}. {s.pendingMods.length === 1
            ? t("Import it in the instance; the server can start without it, but players may not get in.", "Importalo en la instancia; el servidor puede iniciar sin él, pero quizás nadie pueda entrar.")
            : t("Import them in the instance; the server can start without them, but players may not get in.", "Importalos en la instancia; el servidor puede iniciar sin ellos, pero quizás nadie pueda entrar.")}
        </p>
      )}
      {(syncing || report) && (
        <p className="srv-note" role="status">
          {!report ? t("Syncing mods", "Sincronizando mods") : (
            <>
              {report.added.length + report.updated.length + report.removed.length === 0 ? t("No changes", "Sin cambios") : (
                <>
                  {report.added.length === 1
                    ? t("Added 1 mod", "Se agregó 1 mod")
                    : report.added.length > 1 && t(`Added ${report.added.length} mods`, `Se agregaron ${report.added.length} mods`)}
                  {report.updated.length > 0 && `${report.added.length > 0 ? ", " : ""}${report.updated.length === 1
                    ? t("Updated 1", "Se actualizó 1")
                    : t(`Updated ${report.updated.length}`, `Se actualizaron ${report.updated.length}`)}`}
                  {report.removed.length > 0 && `${report.added.length + report.updated.length > 0 ? ", " : ""}${report.removed.length === 1
                    ? t("Removed 1", "Se quitó 1")
                    : t(`Removed ${report.removed.length}`, `Se quitaron ${report.removed.length}`)}`}
                </>
              )}.
              {report.conflicts.length > 0 && ` ${t("Not added because the server already has another version", "No se agregaron porque el servidor ya tiene otra versión")}: ${report.conflicts.join(", ")}.`}
            </>
          )}
        </p>
      )}
      {preparing && <div className="srv-progress"><InstallBar progress={preparing} /></div>}
      <div className="gcard-foot srv-actions">
        {s.status === "stopped" && (
          <Button variant="primary" disabled={busy || installing} title={installing ? t("Installing an update", "Instalando una actualización") : undefined} onClick={() => { onSelect(); void run(start); }}>{t("Start", "Iniciar")}</Button>
        )}
        {!s.consoleLost && (s.status === "starting" || s.status === "running" || s.status === "restarting") && (
          <Button disabled={busy} onClick={() => void run(() => ipc.serverStop(s.id))}>{t("Stop", "Detener")}</Button>
        )}
        {(s.status === "stopping" || s.status === "starting" || (live && s.consoleLost)) && (
          <Button variant="danger" disabled={busy} onClick={() => void run(() => ipc.serverKill(s.id))} title={t("Closes the server without saving", "Cierra el servidor sin guardar")}>
            {t("Force quit", "Forzar cierre")}
          </Button>
        )}
        {s.status === "stopped" && s.loader !== "vanilla" && (
          <Button aria-disabled={busy || undefined} onClick={() => !busy && (linked ? void run(async () => setReport(await sync(null))) : setChoosing(true))}>{t("Sync mods", "Sincronizar mods")}</Button>
        )}
        <Button onClick={onSelect}>{t("Console", "Consola")}</Button>
        <Button onClick={onAccess}>{t("Players", "Jugadores")}</Button>
        <Button onClick={() => setHelping(true)}>{t("Diagnosis", "Diagnóstico")}</Button>
        <Button onClick={onCopies}>{t("World copies", "Copias")}</Button>
        {/* Kept together so the bin never wraps to a line of its own. */}
        <span className="srv-group">
        {!runsPlugins(s.software) && <Button disabled={!s.sharedId && !sharingOn} title={!sharingOn ? t("Sharing servers is turned off for now", "Compartir servidores está apagado por ahora") : undefined} onClick={() => setSharing(true)}>{s.sharedId ? t("View access", "Ver acceso") : t("Share with a friend", "Compartir con un amigo")}</Button>}
        {!live && !confirm && (
          <button type="button" className="icon-btn" aria-label={`${t("Delete", "Eliminar")} ${s.name}`} onClick={() => setConfirm(true)}>
            <TrashIcon width={16} height={16} />
          </button>
        )}
        </span>
        {confirm && (
          <div className="srv-confirm-row">
            <span className="srv-confirm">{s.sharedId ? t("Delete it and end the sharing?", "¿Eliminarlo y terminar de compartirlo?") : t("Delete the server and its world?", "¿Eliminar el servidor y su mundo?")}</span>
            <Button onClick={() => setConfirm(false)}>{t("Cancel", "Cancelar")}</Button>
            <Button variant="danger" disabled={busy} onClick={() => void run(async () => { await ipc.serverDelete(s.id); onRemoved(); })}>{t("Delete", "Eliminar")}</Button>
          </div>
        )}
      </div>
      {(sharing || choice) && createPortal(
        <Suspense fallback={null}>
          {sharing && <SharedDialog s={s} onClose={() => setSharing(false)} onChanged={onChanged} />}
          {choice && (
            <SharedChoiceDialog
              {...choice}
              onClose={() => setChoice(null)}
              onPick={(picked) => {
                setChoice(null);
                void run(async () => { await ipc.sharedResolve(s.id, picked); await start(); });
              }}
            />
          )}
        </Suspense>,
        document.querySelector(".window") ?? document.body,
      )}
      {plugins && createPortal(<PluginsDialog s={s} onClose={() => setPlugins(false)} />, document.querySelector(".window") ?? document.body)}
      {updating && createPortal(<SoftwareUpdateDialog s={s} onClose={() => setUpdating(false)} onChanged={onChanged} />, document.querySelector(".window") ?? document.body)}
      {helping && <HelpDialog target={{ kind: "server", id: s.id, name: s.name, server: s }} onClose={() => setHelping(false)} onChanged={onChanged} />}
      {choosing && createPortal(
        <SyncDialog s={s} onClose={() => setChoosing(false)} onPick={(id) => { setChoosing(false); void run(async () => setReport(await sync(id))); }} />,
        document.querySelector(".window") ?? document.body,
      )}
    </li>
  );
}

function ConsolePanel({ s, onAddress, onError }: { s: ServerInfo; onAddress: (a: string | null) => void; onError: (m: string) => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [lines, setLines] = useState<ServerLog[]>([]);
  const [cmd, setCmd] = useState("");
  const [copied, setCopied] = useState(false);
  const [sharing, setSharing] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let alive = true;
    setLines([]);
    void ipc.serverLogs(s.id).then((l) => alive && setLines((cur) => [...l, ...cur].slice(-MAX_LINES)));
    const off = ipc.onServerLog((l) => {
      if (l.serverId === s.id) setLines((cur) => [...cur, l].slice(-MAX_LINES));
    });
    return () => {
      alive = false;
      off();
    };
  }, [s.id]);

  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const line = cmd.trim();
    if (!line) return;
    setCmd("");
    try {
      await ipc.serverCommand(s.id, line);
    } catch (x) {
      onError(toAppError(x).message);
    }
  };

  const [relink, setRelink] = useState(false);

  const share = async () => {
    setSharing(true);
    setRelink(false);
    try {
      const addr = await ipc.serverShare(s.id);
      onAddress(addr);
      setCopied(await copyText(addr));
      window.setTimeout(() => setCopied(false), 2500);
    } catch (x) {
      const e = toAppError(x);
      if (e.code === "tunnel_invalid_key") setRelink(true);
      else onError(e.message);
    } finally {
      setSharing(false);
    }
  };

  const running = s.status === "running" || s.status === "starting";
  return (
    <section className="srv-console" aria-label={t("Server console", "Consola del servidor")}>
      {relink && <TunnelRelink busy={sharing} onRelink={() => void share()} />}
      <div className="srv-share">
        {s.address ? (
          <>
            <code>{s.address}</code>
            <Button onClick={() => void copyText(s.address!).then((ok) => { setCopied(ok); window.setTimeout(() => setCopied(false), 2000); })}>
              <CopyIcon width={15} height={15} /> {copied ? t("Copied", "Copiado") : t("Copy IP", "Copiar IP")}
            </Button>
            <Button onClick={() => void ipc.serverUnshare().then(() => onAddress(null)).catch((x) => onError(toAppError(x).message))}>
              {t("Stop sharing", "Dejar de compartir")}
            </Button>
          </>
        ) : (
          <Button disabled={!running || sharing} onClick={() => void share()} title={t("Opens a tunnel so friends can join without opening ports", "Abre un túnel para que tus amigos entren sin abrir puertos")}>
            {sharing ? t("Opening tunnel", "Abriendo túnel") : t("Share with a tunnel", "Compartir con un túnel")}
          </Button>
        )}
        {s.litoralOnly && <small>{t("Friends join with their Litoral account.", "Tus amigos entran con su cuenta Litoral.")}</small>}
      </div>
      <div
        ref={box}
        className="logbox srv-log"
        role="log"
        aria-live="off"
        tabIndex={0}
        aria-label={t("Server log", "Registro del servidor")}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {lines.length === 0 ? (
          <p className="log-empty">{s.consoleLost
              ? t("The server is on, but its console was lost.", "El servidor está encendido, pero se perdió su consola.")
              : s.status === "stopped"
              ? t("No output yet. Start the server to see its console.", "Todavía no hay salida. Iniciá el servidor para ver su consola.")
              : t("The server is on. Nothing in the console yet.", "El servidor está encendido. Todavía no hay mensajes en la consola.")}</p>
        ) : (
          lines.map((l, i) => (
            <p key={i} className="log-line" data-level={l.level}>
              <time>{formatClock(l.ts)}</time>
              <span>{l.line}</span>
            </p>
          ))
        )}
      </div>
      <form className="srv-cmd" onSubmit={(e) => void send(e)}>
        <input
          className="input"
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          placeholder={t("Command (for example: say hello, op Name)", "Comando (por ejemplo: say hola, op Nombre)")}
          aria-label={t("Server command", "Comando del servidor")}
          disabled={s.status !== "running" || s.consoleLost}
          maxLength={256}
          autoComplete="off"
          spellCheck={false}
        />
        <Button variant="primary" disabled={s.status !== "running" || !cmd.trim()} onClick={(e) => void send(e as unknown as FormEvent)}>
          {t("Send", "Enviar")}
        </Button>
      </form>
    </section>
  );
}

function NameList({ label, hint, names, onChange }: { label: string; hint: string; names: string[]; onChange: (n: string[]) => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [draft, setDraft] = useState("");
  const add = (e: FormEvent) => {
    e.preventDefault();
    const n = draft.trim();
    if (!n || names.some((x) => x.toLowerCase() === n.toLowerCase())) return setDraft("");
    onChange([...names, n]);
    setDraft("");
  };
  return (
    <Field label={label} hint={hint}>
      <form className="friends-add" onSubmit={add}>
        <input className="input" value={draft} maxLength={16} onChange={(e) => setDraft(e.target.value)} placeholder={t("Player name", "Nombre del jugador")} aria-label={label} autoComplete="off" spellCheck={false} />
        <Button type="submit" disabled={!draft.trim()}>{t("Add", "Agregar")}</Button>
      </form>
      <ul className="plain-list">
        {names.map((n) => (
          <li key={n}>
            <b>{n}</b>{" "}
            <button type="button" className="link" onClick={() => onChange(names.filter((x) => x !== n))} aria-label={t(`Remove ${n}`, `Quitar a ${n}`)}>{t("Remove", "Quitar")}</button>
          </li>
        ))}
      </ul>
    </Field>
  );
}

function ServerBackupsDialog({ s, onClose }: { s: ServerInfo; onClose: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const source = useMemo<BackupSource>(() => ({
    worlds: () => ipc.serverBackupWorlds(s.id),
    list: () => ipc.serverBackupList(s.id),
    create: (w) => ipc.serverBackupCreate(s.id, w),
    restore: (b) => ipc.serverBackupRestore(s.id, b),
    remove: (b) => ipc.serverBackupDelete(s.id, b),
  }), [s.id]);
  const createBlocked = s.status === "stopped" || s.status === "running" ? null : t("Wait until the server finishes starting or stopping.", "Esperá a que el servidor termine de iniciar o detenerse.");
  const restoreBlocked = s.status === "stopped" ? null : t("Stop the server to restore copies.", "Detené el servidor para restaurar copias.");
  return (
    <Dialog wide title={t(`World copies of ${s.name}`, `Copias del mundo de ${s.name}`)} onClose={onClose} footer={<Button onClick={onClose}>{t("Close", "Cerrar")}</Button>}>
      <div className="tools-pane">
        <WorldBackups
          source={source}
          emptyText={t("This server has no world yet. Start it once to create one.", "Este servidor todavía no tiene mundo. Inicialo una vez para crearlo.")}
          createBlocked={createBlocked}
          restoreBlocked={restoreBlocked}
        />
      </div>
    </Dialog>
  );
}

function AccessDialog({ s, onClose }: { s: ServerInfo; onClose: () => void }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [a, setA] = useState<ServerAccess | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<AccessSaved | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    ipc.serverAccessGet(s.id).then(setA, (e) => setErr(toAppError(e).message));
  }, [s.id]);
  const patch = (p: Partial<ServerAccess>) => { setSaved(null); setA((cur) => (cur ? { ...cur, ...p } : cur)); };
  const save = async () => {
    if (!a) return;
    setBusy(true);
    setErr(null);
    try {
      const out = await ipc.serverAccessSet(s.id, a.whitelistEnabled, a.whitelist, a.ops);
      setA(out.access);
      setSaved(out);
    } catch (e) {
      setErr(toAppError(e).message);
    } finally {
      setBusy(false);
    }
  };
  const live = s.status === "running";
  return (
    <Dialog
      wide
      title={t(`Players of ${s.name}`, `Jugadores de ${s.name}`)}
      onClose={onClose}
      footer={<><Button onClick={onClose}>{t("Close", "Cerrar")}</Button><Button variant="primary" disabled={!a || busy} onClick={() => void save()}>{busy ? t("Saving", "Guardando") : t("Save", "Guardar")}</Button></>}
    >
      {a && (
        <div className="form">
          <div className="row">
            <Toggle checked={a.whitelistEnabled} onChange={(v) => patch({ whitelistEnabled: v })} label={t("Only whitelisted players can join", "Solo pueden entrar los de la lista blanca")} />
            <span>{t("Whitelist", "Lista blanca")}</span>
          </div>
          <NameList label={t("Whitelisted players", "Jugadores en la lista blanca")} hint={t("Names are checked by the server, so use each player's exact name.", "El servidor comprueba los nombres, usá el nombre exacto de cada jugador.")} names={a.whitelist} onChange={(whitelist) => patch({ whitelist })} />
          <NameList label={t("Operators", "Operadores")} hint={t("Operators can use admin commands in game.", "Los operadores pueden usar comandos de administrador en el juego.")} names={a.ops} onChange={(ops) => patch({ ops })} />
          <p className="friend-sub">{live ? t("The server is running: changes apply as soon as you save.", "El servidor está encendido: los cambios se aplican al guardar.") : t("The server is stopped: changes apply the next time it starts.", "El servidor está apagado: los cambios se aplican en el próximo inicio.")}</p>
          {saved && saved.unknown.length > 0 && (
            <p className="form-err" role="alert">
              {t(
                `No player with this name exists, so it was not added: ${saved.unknown.join(", ")}. Check the spelling.`,
                `No existe ningún jugador con este nombre, así que no se agregó: ${saved.unknown.join(", ")}. Revisá cómo está escrito.`,
              )}
            </p>
          )}
          {saved && saved.check === "unverified" && <p className="field-hint field-hint-err" role="alert">{t("Saved, but the account server did not answer, so the names could not be checked.", "Se guardó, pero el servidor de cuentas no respondió y no se pudieron comprobar los nombres.")}</p>}
          {saved && saved.check === "open" && <p className="field-hint" role="status">{t("Saved. This server takes any name, so it cannot check whether a player exists.", "Guardado. Este servidor acepta cualquier nombre, así que no puede comprobar si el jugador existe.")}</p>}
          {saved && saved.check === "verified" && saved.unknown.length === 0 && <p className="friend-sub" role="status">{t("Saved.", "Guardado.")}</p>}
        </div>
      )}
      {err && <p className="form-err" role="alert">{err}</p>}
    </Dialog>
  );
}

export function ServersView() {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [list, setList] = useState<ServerInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [accessFor, setAccessFor] = useState<ServerInfo | null>(null);
  const [copiesFor, setCopiesFor] = useState<string | null>(null);
  const copies = list?.find((s) => s.id === copiesFor) ?? null;

  const { job } = useLauncher();
  const reload = useCallback(() => {
    ipc.serverList().then(
      (l) => { setList(l); setError(null); },
      (e) => setError(toAppError(e).message),
    );
  }, []);

  useEffect(() => {
    reload();
    return ipc.onServerState((e) =>
      setList((cur) => cur?.map((s) => (s.id === e.serverId ? { ...s, status: e.status, address: e.status === "stopped" ? null : s.address } : s)) ?? cur),
    );
  }, [reload]);

  // A server created in the background shows up when its download ends.
  useEffect(() => {
    if (!job) reload();
  }, [job, reload]);

  const current = useMemo(() => list?.find((s) => s.id === selected) ?? null, [list, selected]);
  const setAddress = (id: string, a: string | null) => setList((cur) => cur?.map((s) => (s.id === id ? { ...s, address: a } : s)) ?? cur);

  return (
    <div className="page">
      <header className="page-head enter" style={{ "--i": 0 } as CSSProperties}>
        <div>
          <h1 className="page-title">{t("Servers", "Servidores")}</h1>
          <p className="page-sub">{t("Host a server on this PC and let friends join through a tunnel.", "Alojá un servidor en esta PC y dejá que tus amigos entren con un túnel.")}</p>
        </div>
        <div className="page-actions">
          <Button variant="primary" onClick={() => setCreating(true)}>
            <PlusIcon width={16} height={16} /> {t("New server", "Nuevo servidor")}
          </Button>
        </div>
      </header>

      {error && <p className="form-err" role="alert">{error}</p>}
      {list && list.length === 0 && (
        <section className="mods-empty enter">
          <h2>{t("No servers yet", "Todavía no hay servidores")}</h2>
          <p>{t("Create one, start it and share its address with your friends. The server runs on your PC, so keep the PC on; you can close the launcher window.", "Creá uno, inicialo y compartí su dirección con tus amigos. El servidor corre en tu PC: dejala encendida; la ventana del launcher se puede cerrar.")}</p>
        </section>
      )}
      {list && list.length > 0 && (
        <ul className="srv-list" aria-label={t("Servers", "Servidores")}>
          {list.map((s) => (
            <ServerCard
              key={s.id}
              s={s}
              active={s.id === selected}
              onSelect={() => setSelected(s.id)}
              onCopies={() => setCopiesFor(s.id)}
              onAccess={() => setAccessFor(s)}
              onRemoved={() => { if (selected === s.id) setSelected(null); reload(); }}
              onChanged={reload}
              onError={setError}
            />
          ))}
        </ul>
      )}
      {current && <ConsolePanel s={current} onAddress={(a) => setAddress(current.id, a)} onError={setError} />}
      {accessFor && <AccessDialog s={accessFor} onClose={() => setAccessFor(null)} />}
      {copies && <ServerBackupsDialog s={copies} onClose={() => setCopiesFor(null)} />}
      {creating && (
        <CreateServerDialog
          onClose={() => setCreating(false)}
          onCreated={(s) => { setList((cur) => [...(cur ?? []).filter((x) => x.id !== s.id), s]); setSelected(s.id); }}
        />
      )}
    </div>
  );
}
