import { useEffect, useId, useMemo, useState } from "react";
import type { CSSProperties, FormEvent } from "react";
import { BlockedDialog } from "../components/cf/BlockedDialog";
import { ExportInstanceDialog } from "../components/cf/ExportInstanceDialog";
import { ImportPackDialog } from "../components/cf/ImportPackDialog";
import { ImportInstancesDialog } from "../components/instances/ImportInstancesDialog";
import { ScreenshotsDialog } from "../components/instances/ScreenshotsDialog";
import { RustSection, rustPanelOf, useRustClient } from "../components/instances/RustSection";
import { InstanceToolsDialog } from "../components/cf/InstanceToolsDialog";
import { ShareInstanceDialog } from "../components/cf/ShareInstanceDialog";
import { InstalledModsDialog } from "../components/cf/InstalledModsDialog";
import { Button, Dialog, Field, Segmented } from "../components/glass/Glass";
import type { RadioOption } from "../components/glass/Glass";
import { RamSlider } from "../components/glass/RamSlider";
import { AlertIcon, CameraIcon, GaugeIcon, ImportIcon, ShareIcon, ModsIcon, PencilIcon, PlayIcon, PlusIcon, TrashIcon } from "../components/glass/Icons";
import { Scene } from "../components/glass/Scene";
import { DownloadControls, DownloadStatus } from "../components/glass/DownloadStatus";
import { Problems } from "../components/cf/PackResult";
import { useLauncher } from "../hooks/useLauncher";
import { LOADER_LABEL, formatGb, formatMods } from "../lib/format";
import { FALLBACK_VERSIONS, ipc, toAppError } from "../lib/ipc";
import { ramCapMb } from "../lib/ram";
import { defaultRustVersion, isRust, rustBlockReason } from "../lib/rust";
import type { Instance, Loader, LoaderVersion, Runtime } from "../lib/types";
import { useLanguage, tx } from "../lib/language";

const LOADER_ORDER: Loader[] = ["vanilla", "fabric", "quilt", "forge", "neoforge"];

const LOADER_OPTIONS: RadioOption<Loader>[] = LOADER_ORDER.map((value) => ({ value, label: LOADER_LABEL[value] }));

interface Draft {
  name: string;
  mcVersion: string;
  loader: Loader;
  /** "" = Latest stable. */
  loaderVersion: string;
  ramMb: number;
  /** What plays the game. Fixed once the instance exists. */
  runtime: Runtime;
  /** Minecraft version of a Rust instance (Java keeps `mcVersion`). */
  rustMc: string;
  /** Catalog client of a Rust instance; filled in when the dialog submits. */
  rustClient: string;
}

const RUNTIME_OPTIONS = (language: "en" | "es"): RadioOption<Runtime>[] => [
  { value: "java", label: "Java" },
  { value: "rust", label: "Rust", tag: tx(language, "Experimental", "Experimental") },
];

type LoaderVersions =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; list: LoaderVersion[] };

/** Loads the selectable builds for a loader + MC version; stale answers are dropped. */
function useLoaderVersions(loader: Loader, mc: string) {
  const [state, setState] = useState<LoaderVersions>({ status: loader === "vanilla" ? "idle" : "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (loader === "vanilla") {
      setState({ status: "idle" });
      return;
    }
    let alive = true;
    setState({ status: "loading" });
    ipc.listLoaderVersions(loader, mc).then(
      (list) => alive && setState({ status: "ready", list }),
      () => alive && setState({ status: "error" }),
    );
    return () => { alive = false; };
  }, [loader, mc, attempt]);
  return { state, retry: () => setAttempt((n) => n + 1) };
}

function InstanceDialog({
  initial, onClose, onSubmit, mode,
}: {
  initial: Draft;
  mode: "create" | "edit";
  onClose: () => void;
  onSubmit: (d: Draft) => Promise<void>;
}) {
  const { totalRamMb, useLitoral } = useLauncher();
  const { language } = useLanguage();
  const es = language === "es";
  const [d, setD] = useState<Draft>(initial);
  const hintId = useId();
  const rust = d.runtime === "rust";
  const rustState = useRustClient(rust);
  const panel = rustPanelOf(rustState);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [releases, setReleases] = useState<string[]>(FALLBACK_VERSIONS);
  const versions = useMemo(
    () => (releases.includes(d.mcVersion) ? releases : [d.mcVersion, ...releases]),
    [releases, d.mcVersion],
  );
  useEffect(() => {
    let alive = true;
    void ipc.listVersions(d.loader).then((v) => {
      if (!alive) return;
      setReleases(v);
      // A new instance never keeps a Minecraft version the chosen loader cannot run on.
      if (mode === "create") setD((cur) => (v.includes(cur.mcVersion) || !v[0] ? cur : { ...cur, mcVersion: v[0], loaderVersion: "" }));
    });
    return () => { alive = false; };
  }, [d.loader, mode]);
  const lv = useLoaderVersions(rust ? "vanilla" : d.loader, d.mcVersion);
  const noBuilds = !rust && lv.state.status === "ready" && lv.state.list.length === 0;
  // A Rust instance always starts on a version the client lists.
  useEffect(() => {
    if (panel.kind !== "ready" || panel.versions.some((v) => v.mc === d.rustMc)) return;
    if (mode === "edit" && d.rustMc) return;
    setD((cur) => ({ ...cur, rustMc: defaultRustVersion(panel.versions) }));
  }, [panel, d.rustMc, mode]);
  const pinOptions = useMemo(() => {
    if (lv.state.status !== "ready") return [];
    const list = lv.state.list;
    return d.loaderVersion && !list.some((v) => v.version === d.loaderVersion)
      ? [{ version: d.loaderVersion, stable: true }, ...list]
      : list;
  }, [lv.state, d.loaderVersion]);
  const nameOk = d.name.trim().length >= 2;
  const cap = ramCapMb(totalRamMb);
  // Why Create / Save is off in Rust mode: said out loud next to the button, never in silence.
  const reason = !rust
    ? null
    : mode === "create"
      ? rustBlockReason(panel, useLitoral, d.rustMc, es)
      : d.rustMc === initial.rustMc || (panel.kind === "ready" && panel.versions.some((v) => v.mc === d.rustMc))
        ? null
        : tx(language, "The version list is not available right now. Keep the current version or retry.", "La lista de versiones no está disponible ahora. Dejá la versión actual o reintentá.");
  const blocked = !nameOk || busy || noBuilds || reason !== null;
  const hint = reason ?? (!nameOk ? tx(language, "Give it a name of at least 2 characters.", "Poné un nombre de al menos 2 caracteres.") : null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (blocked) return;
    setBusy(true);
    setErr(null);
    try {
      await onSubmit({ ...d, name: d.name.trim(), rustClient: panel.kind === "ready" ? panel.client.id : d.rustClient });
      onClose();
    } catch (x) {
      setErr(toAppError(x).message);
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={mode === "create" ? tx(language, "New instance", "Nueva instancia") : tx(language, "Edit instance", "Editar instancia")}
      onClose={onClose}
      wide
      className="dialog-rt"
      footer={
        <>
          {hint && <span className="foot-hint" id={hintId} role="status">{hint}</span>}
          <Button onClick={onClose}>{tx(language, "Cancel", "Cancelar")}</Button>
          <Button variant="primary" disabled={blocked} aria-describedby={hint ? hintId : undefined} onClick={(e) => void submit(e as unknown as FormEvent)}>
            {mode === "create" ? tx(language, "Create instance", "Crear instancia") : tx(language, "Save changes", "Guardar cambios")}
          </Button>
        </>
      }
    >
      <form onSubmit={(e) => void submit(e)} className="form">
        <Field label={tx(language, "Name", "Nombre")}>
          <input
            className="input"
            value={d.name}
            onChange={(e) => setD({ ...d, name: e.target.value })}
            placeholder={tx(language, "My modpack", "Mi modpack")}
            aria-label={tx(language, "Instance name", "Nombre de la instancia")}
            maxLength={32}
            autoComplete="off"
          />
        </Field>
        {mode === "create" ? (
          <Field label={tx(language, "Game client", "Cliente del juego")}>
            <Segmented
              label={tx(language, "Game client", "Cliente del juego")}
              value={d.runtime}
              options={RUNTIME_OPTIONS(language)}
              onChange={(runtime) => setD({ ...d, runtime })}
            />
            {!rust && <p className="field-hint">{tx(language, "The Minecraft you know: mods, loaders and memory.", "El Minecraft de siempre: mods, cargadores y memoria.")}</p>}
          </Field>
        ) : rust ? (
          <p className="rt-fixed"><span className="rt-flag">Rust</span>{tx(language, "Experimental client. Only the name and the version can change.", "Cliente experimental. Solo se pueden cambiar el nombre y la versión.")}</p>
        ) : null}
        {rust ? (
          <RustSection
            state={rustState}
            panel={panel}
            mode={mode}
            version={d.rustMc}
            onVersion={(rustMc) => setD({ ...d, rustMc })}
            litoralActive={mode === "edit" || useLitoral}
            onLeave={onClose}
          />
        ) : (
          <>
            <Field label={tx(language, "Loader", "Cargador de mods")}>
              <Segmented
                label={tx(language, "Loader", "Cargador de mods")}
                value={d.loader}
                options={LOADER_OPTIONS}
                onChange={(loader) => setD({ ...d, loader, loaderVersion: "" })}
              />
            </Field>
            <Field label={tx(language, "Minecraft version", "Versión de Minecraft")}>
              <select
                className="input"
                value={d.mcVersion}
                aria-label={tx(language, "Minecraft version", "Versión de Minecraft")}
                onChange={(e) => setD({ ...d, mcVersion: e.target.value, loaderVersion: "" })}
              >
                {versions.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
            </Field>
            {d.loader !== "vanilla" && (
              <Field label={tx(language, "Loader version", "Versión del cargador")}>
                <select
                  className="input"
                  value={lv.state.status === "ready" ? d.loaderVersion : ""}
                  aria-label={tx(language, "Loader version", "Versión del cargador")}
                  aria-busy={lv.state.status === "loading"}
                  disabled={lv.state.status !== "ready" || noBuilds}
                  onChange={(e) => setD({ ...d, loaderVersion: e.target.value })}
                >
                  {lv.state.status === "loading" && <option value="">{tx(language, "Loading\u2026", "Cargando\u2026")}</option>}
                  {lv.state.status === "error" && <option value="">{tx(language, "Couldn't load versions", "No se pudieron cargar las versiones")}</option>}
                  {lv.state.status === "ready" && (
                    <>
                      <option value="">{tx(language, "Latest stable", "Última estable")}</option>
                      {pinOptions.map((v) => (
                        <option key={v.version} value={v.version}>{v.stable ? v.version : `${v.version} (beta)`}</option>
                      ))}
                    </>
                  )}
                </select>
                {lv.state.status === "error" && (
                  <p className="field-hint field-hint-err" role="alert">
                    {tx(language, "Latest stable will be used if you continue.", "Se usará la última versión estable si continuás.")}{" "}
                    <button type="button" className="link" onClick={lv.retry}>{tx(language, "Retry", "Reintentar")}</button>
                  </p>
                )}
                {noBuilds && (
                  <p className="field-hint field-hint-err" role="alert">
                    {tx(language, `No ${LOADER_LABEL[d.loader]} builds for Minecraft ${d.mcVersion}. Pick another version.`, `No hay versiones de ${LOADER_LABEL[d.loader]} para Minecraft ${d.mcVersion}. Elegí otra versión.`)}
                  </p>
                )}
              </Field>
            )}
              <div className="field">
                <RamSlider title={tx(language, "Memory", "Memoria")} valueMb={Math.min(d.ramMb, cap)} totalMb={totalRamMb} onChange={(ramMb) => setD({ ...d, ramMb })} />
              </div>
          </>
        )}
        {err && <p className="form-err" role="alert">{err}</p>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

function ConfirmDelete({ inst, onClose, onConfirm }: { inst: Instance; onClose: () => void; onConfirm: () => Promise<void> }) {
  const { language } = useLanguage();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      await onConfirm();
      onClose();
    } catch (x) {
      setErr(toAppError(x).message);
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={tx(language, `Delete ${inst.name}?`, `¿Eliminar ${inst.name}?`)}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{tx(language, "Cancel", "Cancelar")}</Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={() => void run()}
          >
            {err ? tx(language, "Try again", "Reintentar") : tx(language, "Delete instance", "Eliminar instancia")}
          </Button>
        </>
      }
    >
      <p className="dialog-text">
        {isRust(inst)
          ? tx(language, "This removes the instance, its worlds and its files from disk. The Rust client stays installed. This cannot be undone.", "Se eliminarán del disco la instancia, sus mundos y sus archivos. El cliente Rust sigue instalado. Esta acción no se puede deshacer.")
          : tx(language, "This removes the instance, its worlds and its mods from disk. This cannot be undone.", "Se eliminarán del disco la instancia, sus mundos y sus mods. Esta acción no se puede deshacer.")}
      </p>
      {err && <p className="form-err dialog-err" role="alert">{tx(language, "Could not delete the instance.", "No se pudo eliminar la instancia.")} {err}</p>}
    </Dialog>
  );
}

export function InstancesView() {
  const { instances, createInstance, updateInstance, deleteInstance, play, launch, select, setView, pending, notify, job, failures, setFailures } = useLauncher();
  const { language } = useLanguage();
  const [dialog, setDialog] = useState<
    | { kind: "create" }
    | { kind: "edit"; inst: Instance }
    | { kind: "delete"; inst: Instance }
    | { kind: "mods"; inst: Instance }
    | { kind: "blocked"; instanceId: string }
  | { kind: "failed"; instanceId: string }
    | { kind: "import"; path: string }
    | { kind: "export"; inst: Instance }
    | { kind: "tools"; inst: Instance }
    | { kind: "share"; inst: Instance }
    | { kind: "bring" }
    | { kind: "shots"; inst: Instance }
    | null
  >(null);
  const locked = launch.phase !== "idle";

  const startImport = async () => {
    try {
      const path = await ipc.pick("file", "", ["mrpack", "litoralpack"]);
      if (path) setDialog({ kind: "import", path });
    } catch (e) {
      notify(toAppError(e).message, "err");
    }
  };

  return (
    <div className="page">
      <header className="page-head enter" style={{ "--i": 0 } as CSSProperties}>
        <div>
          <h1 className="page-title">{tx(language, "Instances", "Instancias")}</h1>
          <p className="page-sub">{instances.length} {tx(language, "installed", "instaladas")}</p>
        </div>
        <div className="page-actions">
          <Button title={tx(language, "Import a Modrinth .mrpack or a Litoral .litoralpack file", "Importar un .mrpack de Modrinth o un .litoralpack de Litoral")} onClick={() => void startImport()}>
            <ImportIcon width={16} height={16} /> {tx(language, "Import file", "Importar archivo")}
          </Button>
          <Button onClick={() => setDialog({ kind: "bring" })}>
            {tx(language, "From another launcher", "Desde otro launcher")}
          </Button>
          <Button variant="primary" onClick={() => setDialog({ kind: "create" })}>
            <PlusIcon width={16} height={16} /> {tx(language, "New instance", "Nueva instancia")}
          </Button>
        </div>
      </header>

      <div className="igrid">
        {instances.map((i, n) => {
          const rust = isRust(i);
          return (
          <article key={i.id} className="gcard enter" data-runtime={rust ? "rust" : undefined} style={{ "--i": n + 1 } as CSSProperties}>
            <button
              type="button"
              className="gcard-art"
              aria-label={tx(language, `Open ${i.name} on Play`, `Abrir ${i.name} en Jugar`)}
              onClick={() => { select(i.id); setView("play"); }}
            >
              <Scene scene={i.scene} />
            </button>
            {rust && <span className="rt-tag-card">Rust</span>}
            <div className="gcard-body">
              <div className="gcard-title">
                <strong title={i.name}>{i.name}</strong>
                <span>v{i.mcVersion} &middot; {rust ? "Rust" : LOADER_LABEL[i.loader]}</span>
                {job?.instanceId === i.id
                  ? <DownloadStatus title={tx(language, "Downloading", "Descargando")} />
                  : rust
                    ? <span>{tx(language, "Experimental \u00b7 Litoral account", "Experimental \u00b7 cuenta Litoral")}</span>
                    : <span>{formatMods(i.loader, i.modCount, language) ? `${formatMods(i.loader, i.modCount, language)} \u00b7 ` : ""}{formatGb(i.ramMb, language)}</span>}
              </div>
              <div className="gcard-actions">
                <button type="button" className="icon-btn" disabled={job?.instanceId === i.id} aria-label={tx(language, `Edit ${i.name}`, `Editar ${i.name}`)} title={tx(language, "Edit", "Editar")} onClick={() => setDialog({ kind: "edit", inst: i })}>
                  <PencilIcon width={16} height={16} />
                </button>
                {!rust && <button type="button" className="icon-btn" disabled={job?.instanceId === i.id} aria-label={tx(language, `Tools for ${i.name}`, `Herramientas de ${i.name}`)} title={tx(language, "Performance and world backups", "Rendimiento y copias de mundos")} onClick={() => setDialog({ kind: "tools", inst: i })}>
                  <GaugeIcon width={16} height={16} />
                </button>}
                {!rust && <button type="button" className="icon-btn" disabled={job?.instanceId === i.id} aria-label={tx(language, `Share ${i.name}`, `Compartir ${i.name}`)} title={tx(language, "Share with a friend through chat", "Compartir con un amigo por chat")} onClick={() => setDialog({ kind: "share", inst: i })}>
                  <ShareIcon width={16} height={16} />
                </button>}
                {!rust && <button type="button" className="icon-btn" disabled={job?.instanceId === i.id} aria-label={tx(language, `Export ${i.name}`, `Exportar ${i.name}`)} title={tx(language, "Export to a file", "Exportar a un archivo")} onClick={() => setDialog({ kind: "export", inst: i })}>
                  <ImportIcon width={16} height={16} style={{ transform: "scaleY(-1)" }} />
                </button>}
                <button type="button" className="icon-btn" aria-label={tx(language, `Delete ${i.name}`, `Eliminar ${i.name}`)} title={tx(language, "Delete", "Eliminar")} disabled={job?.instanceId === i.id || (launch.phase !== "idle" && launch.instanceId === i.id)} onClick={() => setDialog({ kind: "delete", inst: i })}>
                  <TrashIcon width={16} height={16} />
                </button>
              </div>
            </div>
            <div className="gcard-foot">
                {i.loader !== "vanilla" && (
                  <button type="button" className="mini-btn" disabled={job?.instanceId === i.id} aria-label={tx(language, `Installed mods in ${i.name}`, `Mods instalados en ${i.name}`)} onClick={() => setDialog({ kind: "mods", inst: i })}>
                    <ModsIcon width={14} height={14} /> {tx(language, "Installed mods", "Mods instalados")}
                  </button>
                )}
                {(pending[i.id]?.length ?? 0) > 0 && (
                  <button type="button" className="mini-btn mini-warn" aria-label={tx(language, `${pending[i.id]?.length} files pending for ${i.name}`, `Archivos pendientes de ${i.name}: ${pending[i.id]?.length}`)} onClick={() => setDialog({ kind: "blocked", instanceId: i.id })}>
                    <AlertIcon width={14} height={14} /> {tx(language, `Pending files: ${pending[i.id]?.length}`, `Pendientes: ${pending[i.id]?.length}`)}
                  </button>
                )}
              {(failures[i.id]?.length ?? 0) > 0 && (
                <button type="button" className="mini-btn mini-warn" onClick={() => setDialog({ kind: "failed", instanceId: i.id })}>
                  <AlertIcon width={14} height={14} /> {tx(language, `Failed: ${failures[i.id]?.length}`, `Fallaron: ${failures[i.id]?.length}`)}
                </button>
              )}
              <button type="button" className="mini-btn" disabled={job?.instanceId === i.id} aria-label={tx(language, `Screenshots of ${i.name}`, `Capturas de ${i.name}`)} onClick={() => setDialog({ kind: "shots", inst: i })}>
                <CameraIcon width={14} height={14} /> {tx(language, "Screenshots", "Capturas")}
              </button>
              <button type="button" className="icon-btn icon-play" aria-label={tx(language, `Play ${i.name}`, `Jugar ${i.name}`)} disabled={locked || job?.instanceId === i.id} onClick={() => void play(i.id)}>
                <PlayIcon width={14} height={14} />
              </button>
            </div>
          </article>
          );
        })}
        {job?.pack && !instances.some((i) => i.id === job.instanceId) && (
          <article className="gcard gcard-new gcard-loading">
            <strong title={job.title}>{job.title}</strong>
            <DownloadStatus title={job.kind === "import" ? tx(language, "Importing instance", "Importando instancia") : tx(language, "Downloading instance", "Descargando instancia")} />
            <DownloadControls />
          </article>
        )}
        <button type="button" className="gcard gcard-new enter" style={{ "--i": instances.length + 1 } as CSSProperties} onClick={() => setDialog({ kind: "create" })}>
          <PlusIcon width={22} height={22} />
          <span>{tx(language, "Create a new instance", "Crear una instancia")}</span>
        </button>
      </div>

      {dialog?.kind === "create" && (
        <InstanceDialog
          mode="create"
          initial={{ name: "", mcVersion: "1.21.1", loader: "vanilla", loaderVersion: "", ramMb: 6144, runtime: "java", rustMc: "", rustClient: "" }}
          onClose={() => setDialog(null)}
          onSubmit={(d) =>
            d.runtime === "rust"
              ? createInstance({ name: d.name, mcVersion: d.rustMc, loader: "vanilla", ramMb: 1024, runtime: "rust", rustClient: d.rustClient })
              : createInstance({ name: d.name, mcVersion: d.mcVersion, loader: d.loader, ramMb: d.ramMb, loaderVersion: d.loader === "vanilla" ? "" : d.loaderVersion })}
        />
      )}
      {dialog?.kind === "edit" && (
        <InstanceDialog
          mode="edit"
          initial={{
            name: dialog.inst.name, mcVersion: dialog.inst.mcVersion, loader: dialog.inst.loader, loaderVersion: dialog.inst.loaderVersion ?? "", ramMb: dialog.inst.ramMb,
            runtime: isRust(dialog.inst) ? "rust" : "java", rustMc: isRust(dialog.inst) ? dialog.inst.mcVersion : "", rustClient: dialog.inst.rustClient ?? "",
          }}
          onClose={() => setDialog(null)}
          onSubmit={(d) => {
            // A Rust instance has no loader or memory: only the name and the version go to the backend.
            if (d.runtime === "rust") return updateInstance(dialog.inst.id, { name: d.name, mcVersion: d.rustMc });
            const { loader, loaderVersion, runtime: _r, rustMc: _m, rustClient: _c, ...rest } = d;
            const pin = loader === "vanilla" ? "" : loaderVersion;
            return updateInstance(dialog.inst.id, loader === dialog.inst.loader ? { ...rest, loaderVersion: pin } : { ...rest, loader, loaderVersion: pin });
          }}
        />
      )}
      {dialog?.kind === "mods" && <InstalledModsDialog inst={dialog.inst} onClose={() => setDialog(null)} />}
      {dialog?.kind === "share" && <ShareInstanceDialog inst={dialog.inst} onClose={() => setDialog(null)} />}
      {dialog?.kind === "tools" && <InstanceToolsDialog inst={dialog.inst} onClose={() => setDialog(null)} />}
      {dialog?.kind === "export" && <ExportInstanceDialog inst={dialog.inst} onClose={() => setDialog(null)} />}
      {dialog?.kind === "blocked" && <BlockedDialog instanceId={dialog.instanceId} onClose={() => setDialog(null)} />}
      {dialog?.kind === "failed" && (
        <Dialog
          title={tx(language, "Failed downloads", "Descargas que fallaron")}
          onClose={() => setDialog(null)}
          footer={<>
            <Button onClick={() => { setFailures(dialog.instanceId, []); setDialog(null); }}>{tx(language, "Dismiss", "Descartar")}</Button>
            <Button variant="primary" onClick={() => setDialog(null)}>{tx(language, "Close", "Cerrar")}</Button>
          </>}
        >
          <Problems failed={failures[dialog.instanceId] ?? []} blocked={[]} />
        </Dialog>
      )}
      {dialog?.kind === "import" && (
        <ImportPackDialog path={dialog.path} onClose={() => setDialog(null)} onBlocked={(id) => setDialog({ kind: "blocked", instanceId: id })} />
      )}
      {dialog?.kind === "bring" && <ImportInstancesDialog onClose={() => setDialog(null)} />}
      {dialog?.kind === "shots" && <ScreenshotsDialog inst={dialog.inst} onClose={() => setDialog(null)} />}
      {dialog?.kind === "delete" && (
        <ConfirmDelete inst={dialog.inst} onClose={() => setDialog(null)} onConfirm={() => deleteInstance(dialog.inst.id)} />
      )}
    </div>
  );
}
