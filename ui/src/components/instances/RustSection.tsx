import { useCallback, useEffect, useRef, useState } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { formatBytes } from "../../lib/format";
import { useInlineConfirm } from "../../lib/inlineConfirm";
import { ipc, isCancelled, toAppError } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";
import { localized, openAccountMenu, rustJobTitle, originOf, rustPanel, shortHash, supportHint, supportLabel } from "../../lib/rust";
import type { RustData, RustPanel } from "../../lib/rust";
import type { RustClientInfo, RustInstallStatus, RustVersion } from "../../lib/types";
import { ExternalLink } from "../cf/ExternalLink";
import { Button, Field, radioKeys } from "../glass/Glass";
import { AlertIcon, CheckIcon, DownloadIcon } from "../glass/Icons";
import { RustReinstall } from "./RustReinstall";
import { DownloadControls, DownloadStatus } from "../glass/DownloadStatus";

/* ------------------------------------------------------------------ */
/* Data: catalog, versions and install state of the client             */
/* ------------------------------------------------------------------ */

export interface RustClientState {
  data: RustData | null;
  /** The request failed and there is nothing saved to show. */
  error: string | null;
  /** A refresh failed but a copy is on screen. */
  refreshError: string | null;
  loading: boolean;
  /** `refresh` asks for a fresh catalog (the "Retry" buttons). */
  reload: (refresh?: boolean) => void;
}

/** Loads the Rust catalog the first time `enabled` turns on (the Java dialog never pays for it). */
export function useRustClient(enabled: boolean): RustClientState {
  const [data, setData] = useState<RustData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const turn = useRef(0);
  const have = useRef(false);
  const started = useRef(false);

  const reload = useCallback((refresh = false) => {
    const mine = ++turn.current;
    setLoading(true);
    void (async () => {
      try {
        const catalog = await ipc.rustCatalog(refresh);
        const client = catalog.clients[0] ?? null;
        let versions: RustVersion[] = [];
        let status: RustInstallStatus = { state: "unavailable" };
        if (client) [versions, status] = await Promise.all([ipc.rustListVersions(client.id), ipc.rustStatus(client.id)]);
        if (mine !== turn.current) return;
        have.current = true;
        setData({ catalog, client, versions, status });
        setError(null);
        setRefreshError(null);
      } catch (e) {
        if (mine !== turn.current) return;
        const message = toAppError(e).message;
        if (have.current) setRefreshError(message);
        else setError(message);
      } finally {
        if (mine === turn.current) setLoading(false);
      }
    })();
  }, []);

  useEffect(() => {
    if (enabled && !started.current) {
      started.current = true;
      reload();
    }
  }, [enabled, reload]);
  // Unmounting drops any answer in flight; `started` resets so a remount (StrictMode) loads again.
  useEffect(() => () => { turn.current++; started.current = false; }, []);

  return { data, error, refreshError, loading, reload };
}

export const rustPanelOf = (s: RustClientState): RustPanel => rustPanel(s.data, s.error);

/* ------------------------------------------------------------------ */
/* Pieces                                                              */
/* ------------------------------------------------------------------ */

/** What the player must know before choosing Rust. Always visible: it is not a footnote. */
export function RustFacts() {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  return (
    <div className="rt-facts" role="note" aria-label={t("About the Rust client", "Sobre el cliente Rust")}>
      <p className="rt-facts-head">
        <span className="rt-flag">{t("Experimental", "Experimental")}</span>
        {t("A Minecraft client written in Rust.", "Un cliente de Minecraft escrito en Rust.")}
      </p>
      <ul>
        <li>{t("No mods.", "Sin mods.")}</li>
        <li>{t("Litoral accounts only.", "Solo cuentas Litoral.")}</li>
        <li>{t("Joins Litoral servers and LAN games; not Mojang servers with the official login.", "Se une a servidores Litoral y a partidas LAN; no a servidores de Mojang con login oficial.")}</li>
        <li>{t("Java worlds may not open.", "Los mundos de Java pueden no abrir.")}</li>
      </ul>
    </div>
  );
}

/** Litoral account missing or not selected: says it and offers the way out. */
export function LitoralNeeded({ onLeave }: { onLeave?: () => void }) {
  const { language } = useLanguage();
  const { litoral, chooseLitoral } = useLauncher();
  const t = (en: string, es: string) => tx(language, en, es);
  return (
    <div className="notice notice-warn rt-account" role="status">
      <AlertIcon width={16} height={16} />
      <div>
        <p>
          {litoral
            ? t(`You are signed in as ${litoral.name}, but it is not the account in use. Rust instances play only with a Litoral account.`, `Iniciaste sesión como ${litoral.name}, pero no es la cuenta en uso. Las instancias Rust se juegan solo con una cuenta Litoral.`)
            : t("Rust instances play only with a Litoral account. Sign in with yours from your profile, bottom left.", "Las instancias Rust se juegan solo con una cuenta Litoral. Iniciá sesión con la tuya desde tu perfil, abajo a la izquierda.")}
        </p>
        <div className="rt-actions">
          {litoral ? (
            <Button onClick={() => chooseLitoral(true)}>{t("Use my Litoral account", "Usar mi cuenta Litoral")}</Button>
          ) : (
            <Button onClick={() => { onLeave?.(); window.setTimeout(openAccountMenu, 0); }}>{t("Open my profile", "Abrir mi perfil")}</Button>
          )}
        </div>
      </div>
    </div>
  );
}

function Skeleton() {
  const { language } = useLanguage();
  return (
    <div className="rt-skel" role="status" aria-live="polite">
      <i /><i /><i />
      <span className="sr-only">{tx(language, "Loading Minecraft versions", "Cargando versiones de Minecraft")}</span>
    </div>
  );
}

/** Loading, error, empty, "coming soon" and "not for your system": one calm block each, never a blank space. */
function StateNote({ panel, state, mode }: { panel: Exclude<RustPanel, { kind: "ready" }>; state: RustClientState; mode: "create" | "edit" }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  if (panel.kind === "loading") return <Skeleton />;
  const retry = (label: string) => (
    <div className="rt-actions">
      <Button disabled={state.loading} aria-busy={state.loading} onClick={() => state.reload(true)}>{state.loading ? t("Checking\u2026", "Comprobando\u2026") : label}</Button>
    </div>
  );
  if (panel.kind === "error") {
    return (
      <div className="notice notice-err" role="alert">
        <AlertIcon width={16} height={16} />
        <div>
          <p>{panel.message}</p>
          {retry(t("Retry", "Reintentar"))}
        </div>
      </div>
    );
  }
  if (panel.kind === "unavailable") {
    return (
      <div className="rt-soon" role="status">
        <span className="rt-soon-tag">{t("Coming soon", "Próximamente")}</span>
        <p>{t("The Rust client is not published yet.", "El cliente Rust todavía no está publicado.")}</p>
        <small>{mode === "create" ? t("When it is, you will pick its Minecraft version here.", "Cuando lo esté, vas a elegir su versión de Minecraft acá.") : t("You can still rename this instance.", "Igual podés cambiarle el nombre a esta instancia.")}</small>
        {retry(t("Check again", "Comprobar de nuevo"))}
      </div>
    );
  }
  if (panel.kind === "unsupported") {
    return (
      <div className="rt-soon" role="status">
        <span className="rt-soon-tag">{t("Not for this system", "No para este sistema")}</span>
        <p>{t("There is no Rust client for your system yet.", "Todavía no hay cliente Rust para tu sistema.")}</p>
        <small>{t("Java instances keep working as always.", "Las instancias Java siguen funcionando como siempre.")}</small>
      </div>
    );
  }
  return (
    <div className="rt-soon" role="status">
      <span className="rt-soon-tag">{t("Nothing to pick", "Nada para elegir")}</span>
      <p>{t("The Rust client lists no Minecraft versions right now.", "El cliente Rust no lista versiones de Minecraft por ahora.")}</p>
      {retry(t("Check again", "Comprobar de nuevo"))}
    </div>
  );
}

function Offline({ panel, state }: { panel: Extract<RustPanel, { kind: "ready" }>; state: RustClientState }) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  if (!panel.stale && panel.source !== "embedded" && !state.refreshError) return null;
  return (
    <div className="notice notice-warn rt-offline" role="status">
      <AlertIcon width={16} height={16} />
      <div>
        <p>
          {panel.source === "embedded"
            ? t("No connection: showing the list that comes with the launcher.", "Sin conexión: se muestra la lista que viene con el launcher.")
            : t("No connection: showing the last saved list.", "Sin conexión: se muestra la última lista guardada.")}
          {state.refreshError ? ` ${state.refreshError}` : ""}
        </p>
        <div className="rt-actions">
          <Button disabled={state.loading} aria-busy={state.loading} onClick={() => state.reload(true)}>
            {state.loading ? t("Checking\u2026", "Comprobando\u2026") : t("Retry", "Reintentar")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function VersionList({ versions, value, onChange, locked }: { versions: RustVersion[]; value: string; onChange: (mc: string) => void; locked: boolean }) {
  const { language } = useLanguage();
  const es = language === "es";
  const t = (en: string, es_: string) => tx(language, en, es_);
  const stop = versions.find((v) => v.mc === value) ?? versions[0];
  return (
    <>
      <div className="rt-vers" role="radiogroup" aria-label={t("Minecraft version", "Versión de Minecraft")} onKeyDown={locked ? undefined : radioKeys}>
        {versions.map((v) => {
          const caveat = localized(v.caveat, es);
          return (
            <button
              key={v.mc}
              type="button"
              role="radio"
              aria-checked={v.mc === value}
              data-on={v.mc === value}
              data-caveat={caveat ? "true" : undefined}
              className="rt-ver"
              disabled={locked}
              tabIndex={v === stop ? 0 : -1}
              title={supportHint(v.support, es)}
              onClick={() => onChange(v.mc)}
            >
              <span className="rt-ver-main">
                <b>{v.mc}</b>
                <span className="rt-support" data-support={v.support}>{supportLabel(v.support, es)}</span>
              </span>
              {caveat && <small className="rt-caveat">{caveat}</small>}
            </button>
          );
        })}
      </div>
      <p className="field-hint rt-legend">
        {t("Native: the protocol it was written for. Translated: through a protocol translation. Untested: nobody tried it yet.", "Nativa: el protocolo para el que se escribió. Traducida: con traducción de protocolo. Sin probar: nadie la probó todavía.")}
      </p>
    </>
  );
}

/** Client install state, with the download confirmation (origin, size and hash) and the shared progress bar. */
function ClientBox({ client, installed, tag, onChanged }: { client: RustClientInfo; installed: boolean; tag: string | null; onChanged: () => void }) {
  const { language } = useLanguage();
  const { job, queued, runInstall, notify } = useLauncher();
  const t = (en: string, es: string) => tx(language, en, es);
  const [ask, setAsk] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useInlineConfirm(ask, () => setAsk(false));
  const askRef = useRef<HTMLDivElement>(null);
  // The sticky footer of the dialog must not hide the confirmation.
  useEffect(() => { if (ask) askRef.current?.scrollIntoView({ block: "nearest" }); }, [ask]);

  const jobTitle = rustJobTitle(language === "es");
  const running = !installed && job?.title === jobTitle;
  const waiting = !running && queued.some((q) => q.title === jobTitle);
  const origin = originOf(client);
  const hash = shortHash(client.sha256);
  const size = client.sizeBytes ? formatBytes(client.sizeBytes, language) : null;

  const start = () => {
    setAsk(false);
    setErr(null);
    // Quiet: while this dialog is open the failure shows in it (a toast would sit over the Create button).
    runInstall(jobTitle, false, null, () => ipc.rustInstall(client.id), true).then(
      () => alive.current && onChanged(),
      (e) => {
        if (isCancelled(e)) { if (alive.current) onChanged(); return; }
        const message = toAppError(e).message;
        if (alive.current) { setErr(message); onChanged(); }
        else notify(tx(language, `Could not install ${client.name}: ${message}`, `No se pudo instalar ${client.name}: ${message}`), "err");
      },
    );
  };

  return (
    <div className="rt-client" data-state={installed ? "installed" : running ? "busy" : "idle"}>
      <div className="rt-client-head">
        <div className="rt-client-name">
          <strong>{client.name}</strong>
          <small>{client.tag}{client.basedOn ? ` \u00b7 ${t("based on", "basado en")} ${client.basedOn}` : ""} &middot; {client.license}</small>
        </div>
        {installed ? (
          <span className="rt-state rt-state-ok"><CheckIcon width={14} height={14} /> {t("Installed", "Instalado")}{tag ? ` ${tag}` : ""}</span>
        ) : running || waiting ? null : (
          <span className="rt-state">{t("Not installed", "No instalado")}{size ? ` \u00b7 ${size}` : ""}</span>
        )}
      </div>

      {installed && <RustReinstall client={client.id} onDone={onChanged} />}

      {!installed && !running && !waiting && !ask && !err && (
        <>
          <p className="field-hint">{t("It downloads by itself the first time you play. You can get it now.", "Se descarga sola la primera vez que jugás. Podés bajarla ahora.")}</p>
          <div className="rt-actions">
            <Button onClick={() => setAsk(true)}><DownloadIcon width={15} height={15} /> {t("Download now", "Descargar ahora")}</Button>
          </div>
        </>
      )}

      {ask && (
        <div ref={askRef} className="rt-ask" role="group" aria-label={t("Confirm download", "Confirmar descarga")}>
          <dl className="rt-dl">
            <div><dt>{t("From", "Origen")}</dt><dd>{origin ?? "github.com/Mates-Labs"}</dd></div>
            <div><dt>{t("Size", "Tamaño")}</dt><dd>{size ?? "\u2014"}</dd></div>
            <div><dt>{t("Version", "Versión")}</dt><dd>{client.tag}</dd></div>
            <div><dt>SHA-256</dt><dd className="rt-hash" title={client.sha256 ?? undefined}>{hash ?? t("pinned by the list", "fijado por la lista")}</dd></div>
          </dl>
          <p className="field-hint">{t("It is checked against that hash and thrown away if it does not match.", "Se comprueba contra ese hash y se descarta si no coincide.")}</p>
          <div className="rt-actions">
            <Button onClick={() => setAsk(false)}>{t("Cancel", "Cancelar")}</Button>
            <Button variant="primary" onClick={start}>{t("Download", "Descargar")}</Button>
          </div>
        </div>
      )}

      {running && (
        <div className="rt-progress">
          <DownloadStatus />
          <DownloadControls />
        </div>
      )}
      {waiting && <p className="field-hint" role="status">{t("Waiting for the other download to finish.", "Esperando a que termine la otra descarga.")}</p>}

      {err && (
        <div className="notice notice-err" role="alert">
          <AlertIcon width={16} height={16} />
          <div>
            <p>{err}</p>
            <div className="rt-actions"><Button onClick={() => { setErr(null); setAsk(true); }}>{t("Try again", "Probar de nuevo")}</Button></div>
          </div>
        </div>
      )}
      {client.sourceUrl && (
        <p className="field-hint rt-src">{t("Open source (GPL).", "Código abierto (GPL).")} <ExternalLink href={client.sourceUrl}>{t("Source code", "Código fuente")}</ExternalLink></p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* The whole Rust half of the instance dialog                          */
/* ------------------------------------------------------------------ */

export function RustSection({
  state, panel, mode, version, onVersion, litoralActive, onLeave,
}: {
  state: RustClientState;
  panel: RustPanel;
  mode: "create" | "edit";
  version: string;
  onVersion: (mc: string) => void;
  litoralActive: boolean;
  /** Closes the dialog (the profile menu is under it). */
  onLeave: () => void;
}) {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  return (
    <div className="rt-section">
      {mode === "create" && <RustFacts />}
      {!litoralActive && <LitoralNeeded onLeave={onLeave} />}
      <Field label={t("Minecraft version", "Versión de Minecraft")}>
        {panel.kind === "ready" ? (
          <>
            <Offline panel={panel} state={state} />
            <VersionList versions={panel.versions} value={version} onChange={onVersion} locked={false} />
          </>
        ) : (
          <StateNote panel={panel} state={state} mode={mode} />
        )}
      </Field>
      {panel.kind === "ready" && (
        <ClientBox client={panel.client} installed={panel.installed} tag={panel.tag} onChanged={() => state.reload()} />
      )}
    </div>
  );
}
