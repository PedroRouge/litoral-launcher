import type { CSSProperties, FormEvent, ReactElement } from "react";
import { useEffect, useState } from "react";
import { ExternalLink } from "../components/cf/ExternalLink";
import { Button, Segmented, Toggle } from "../components/glass/Glass";
import { EyeIcon, EyeOffIcon } from "../components/glass/Icons";
import { useLauncher } from "../hooks/useLauncher";
import { useUpdater } from "../hooks/useUpdater";
import { JVM_PRESETS, ipc, toAppError } from "../lib/ipc";
import type { JvmPreset } from "../lib/types";
import { useLanguage, tx } from "../lib/language";

export function SettingsView() {
  const { settings, updateSettings, notify, cfConnected, setCfConnected } = useLauncher();
  const { language, setLanguage } = useLanguage();
  const [javaError, setJavaError] = useState<string | null>(null);
  // The key lives only in this field until Save; it is cleared right after and never stored in the webview.
  const [cfKey, setCfKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [cfBusy, setCfBusy] = useState(false);
  const [cfError, setCfError] = useState<string | null>(null);

  const saveKey = async (e: FormEvent) => {
    e.preventDefault();
    const k = cfKey.trim();
    if (!k || cfBusy) return;
    setCfBusy(true);
    setCfError(null);
    try {
      await ipc.cfSetKey(k);
      setCfKey("");
      setShowKey(false);
      setCfConnected(true);
      notify(tx(language, "CurseForge connected", "CurseForge conectado"));
    } catch (x) {
      setCfError(toAppError(x).message);
    } finally {
      setCfBusy(false);
    }
  };

  // Validate the Java path as it is typed (debounced); empty means automatic.
  useEffect(() => {
    let alive = true;
    const t = window.setTimeout(() => {
      ipc.validateJava(settings.javaPath).then(
        () => alive && setJavaError(null),
        (e) => alive && setJavaError(toAppError(e).message),
      );
    }, 300);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [settings.javaPath]);

  const browse = async (kind: "folder" | "file", current: string, apply: (p: string) => void) => {
    try {
      const p = await ipc.pick(kind, current);
      if (p) apply(p);
    } catch (e) {
      notify(toAppError(e).message, "err");
    }
  };

  const setPreset = (p: JvmPreset) => {
    if (p === "custom") updateSettings({ jvmPreset: p });
    else updateSettings({ jvmPreset: p, jvmFlags: JVM_PRESETS[p] });
  };

  return (
    <div className="page">
      <header className="page-head enter" style={{ "--i": 0 } as CSSProperties}>
        <div>
          <h1 className="page-title">{tx(language, "Settings", "Configuración")}</h1>
          <p className="page-sub">{tx(language, "Changes are saved automatically", "Los cambios se guardan automáticamente")}</p>
        </div>
      </header>

      <div className="stack">
        <section className="group enter" style={{ "--i": 1 } as CSSProperties} aria-labelledby="g-language">
          <h2 id="g-language">{tx(language, "Language", "Idioma")}</h2>
          <div className="row">
            <span className="row-text"><b>{tx(language, "App language", "Idioma de la app")}</b><small>{tx(language, "Choose English or Spanish. This setting is saved on this device.", "Elegí inglés o español. La preferencia se guarda en este dispositivo.")}</small></span>
            <select className="input language-select" value={language} aria-label={tx(language, "App language", "Idioma de la app")} onChange={(e) => setLanguage(e.target.value === "es" ? "es" : "en")}>
              <option value="en">English</option>
              <option value="es">Español</option>
            </select>
          </div>
        </section>
        <section className="group enter" style={{ "--i": 1 } as CSSProperties} aria-labelledby="g-paths">
          <h2 id="g-paths">{tx(language, "Paths", "Rutas")}</h2>
          <div className="row">
            <span className="row-text"><b id="l-dir">{tx(language, "Instances folder", "Carpeta de instancias")}</b><small>{tx(language, "Where worlds, mods and configs live.", "Ubicación de mundos, mods y configuraciones.")}</small></span>
            <div className="path-ctl">
              <input className="input mono" value={settings.instancesDir} title={settings.instancesDir} spellCheck={false}
                aria-labelledby="l-dir"
                onChange={(e) => updateSettings({ instancesDir: e.target.value })} />
              <Button title={tx(language, "Browse for instances folder", "Buscar carpeta de instancias")} aria-label={tx(language, "Browse for instances folder", "Buscar carpeta de instancias")} onClick={() => void browse("folder", settings.instancesDir, (p) => updateSettings({ instancesDir: p }))}>{tx(language, "Browse", "Examinar")}</Button>
            </div>
          </div>
          <div className="row row-top">
            <span className="row-text"><b id="l-java">{tx(language, "Java path", "Ruta de Java")}</b><small>{tx(language, "Leave empty to download and manage Java automatically.", "Dejalo vacío para que el launcher gestione Java automáticamente.")}</small></span>
            <div className="path-col">
              <div className="path-ctl">
                <input className="input mono" value={settings.javaPath} title={settings.javaPath || tx(language, "Automatic (Java 17 / 21)", "Automático (Java 17 / 21)")} placeholder={tx(language, "Automatic (Java 17 / 21)", "Automático (Java 17 / 21)")} spellCheck={false}
                  aria-labelledby="l-java" aria-invalid={javaError ? true : undefined} aria-describedby={javaError ? "java-err" : undefined}
                  onChange={(e) => updateSettings({ javaPath: e.target.value })} />
                <Button title={tx(language, "Browse for Java executable", "Buscar ejecutable de Java")} aria-label={tx(language, "Browse for Java executable", "Buscar ejecutable de Java")} onClick={() => void browse("file", settings.javaPath, (p) => updateSettings({ javaPath: p }))}>{tx(language, "Browse", "Examinar")}</Button>
              </div>
              {javaError && <p id="java-err" className="form-err" role="alert">{javaError}</p>}
            </div>
          </div>
        </section>

        <section className="group enter" style={{ "--i": 2 } as CSSProperties} aria-labelledby="g-cf">
          <h2 id="g-cf">CurseForge</h2>
          <form className="row row-top" onSubmit={(e) => void saveKey(e)}>
            <span className="row-text">
              <b id="l-cf">{tx(language, "API key", "Clave de API")} <span className="cf-status" data-on={cfConnected === true} role="status">{cfConnected === null ? tx(language, "Checking", "Verificando") : cfConnected ? tx(language, "Connected", "Conectado") : tx(language, "No key", "Sin clave")}</span></b>
              <small>
                {tx(language,
                  "Powers the mod and modpack catalog. It is stored by the launcher, never shown again, and can also come from the CURSEFORGE_API_KEY environment variable.",
                  "Habilita el catálogo de mods y modpacks. El launcher la guarda, no se vuelve a mostrar y también puede venir de la variable de entorno CURSEFORGE_API_KEY.")}{" "}
                <ExternalLink href="https://console.curseforge.com/">{tx(language, "Get a free key", "Conseguir una clave gratis")}</ExternalLink>
              </small>
            </span>
            <div className="path-col">
              <div className="path-ctl">
                <div className="key-field">
                  <input
                    className="input mono"
                    type={showKey ? "text" : "password"}
                    value={cfKey}
                    onChange={(e) => { setCfKey(e.target.value); setCfError(null); }}
                    placeholder={cfConnected ? tx(language, "Paste a new key to replace it", "Pegá una clave nueva para reemplazarla") : tx(language, "Paste your API key", "Pegá tu clave de API")}
                    aria-labelledby="l-cf"
                    aria-invalid={cfError ? true : undefined}
                    aria-describedby={cfError ? "cf-err" : undefined}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    name="curseforge-api-key"
                  />
                  <button
                    type="button"
                    className="icon-btn key-eye"
                    aria-label={showKey ? tx(language, "Hide key", "Ocultar clave") : tx(language, "Show key", "Mostrar clave")}
                    aria-pressed={showKey}
                    onClick={() => setShowKey((v) => !v)}
                  >
                    {showKey ? <EyeOffIcon width={16} height={16} /> : <EyeIcon width={16} height={16} />}
                  </button>
                </div>
                <Button type="submit" variant="primary" disabled={!cfKey.trim() || cfBusy}>{cfBusy ? tx(language, "Checking", "Verificando") : tx(language, "Save", "Guardar")}</Button>
              </div>
              {cfError && <p id="cf-err" className="form-err" role="alert">{cfError}</p>}
            </div>
          </form>
        </section>

        <section className="group enter" style={{ "--i": 3 } as CSSProperties} aria-labelledby="g-jvm">
          <h2 id="g-jvm">{tx(language, "JVM flags", "Parámetros de JVM")}</h2>
          <div className="row">
            <span className="row-text"><b>{tx(language, "Preset", "Perfil")}</b><small>{tx(language, "Memory (-Xmx) comes from each instance's RAM slider.", "La memoria (-Xmx) se configura desde el control de RAM de cada instancia.")}</small></span>
            <Segmented
            label={tx(language, "JVM preset", "Perfil de JVM")}
              value={settings.jvmPreset}
              onChange={setPreset}
              options={[
                { value: "aikar", label: "Aikar (G1GC)" },
                { value: "zgc", label: "ZGC" },
                { value: "custom", label: tx(language, "Custom", "Personalizado") },
              ]}
            />
          </div>
          <textarea
            className="input mono flags"
            rows={4}
            value={settings.jvmFlags}
            spellCheck={false}
            aria-label="JVM flags"
            onChange={(e) => updateSettings({ jvmFlags: e.target.value, jvmPreset: "custom" })}
          />
        </section>

        <section className="group enter" style={{ "--i": 4 } as CSSProperties} aria-labelledby="g-look">
          <h2 id="g-look">{tx(language, "Appearance and performance", "Apariencia y rendimiento")}</h2>
          <div className="row">
            <span className="row-text"><b>{tx(language, "Glass blur", "Desenfoque")}</b><small>{settings.blur === 0 ? tx(language, "Off, flat panels", "Desactivado, paneles planos") : `${settings.blur}px`}</small></span>
            <input
              className="range range-sm"
              type="range" min={0} max={48} step={2}
              value={settings.blur}
              aria-label={tx(language, "Glass blur intensity", "Intensidad del desenfoque")}
              style={{ "--pct": `${(settings.blur / 48) * 100}%` } as CSSProperties}
              onChange={(e) => updateSettings({ blur: Number(e.target.value) })}
            />
          </div>
          <div className="row">
            <span className="row-text">
              <b>{tx(language, "Low power while playing", "Ahorro de recursos al jugar")}</b>
              <small>{tx(language, "Closes the launcher window when the game starts and keeps only a tray icon. It reopens when the game exits.", "Oculta la ventana del launcher al iniciar el juego y deja un ícono en la bandeja. La ventana vuelve al cerrar el juego.")}</small>
            </span>
            <Toggle label={tx(language, "Low power while playing", "Ahorro de recursos al jugar")} checked={settings.lowPower} onChange={(v) => updateSettings({ lowPower: v })} />
          </div>
        </section>
        <UpdatesGroup />
        <AboutGroup />
      </div>
    </div>
  );
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function UpdatesGroup() {
  const { settings, updateSettings } = useLauncher();
  const { language } = useLanguage();
  const { state, currentVersion, gameRunning, check, download, restart, retry } = useUpdater();

  const pct = state.kind === "downloading" && state.progress !== null ? Math.round(state.progress * 100) : null;

  let status: string;
  switch (state.kind) {
    case "idle": status = tx(language, "Not checked yet.", "Todavía no se buscaron actualizaciones."); break;
    case "checking": status = tx(language, "Checking for updates", "Buscando actualizaciones"); break;
    case "uptodate": status = tx(language, `You're up to date. Checked at ${clock(state.at)}.`, `Tenés la última versión. Buscado a las ${clock(state.at)}.`); break;
    case "unreachable": status = tx(language, `Couldn't check for updates (tried at ${clock(state.at)}).`, `No se pudo buscar actualizaciones (intento a las ${clock(state.at)}).`); break;
    case "available": status = tx(language, `Version ${state.info.version} is available.`, `La versión ${state.info.version} está disponible.`); break;
    case "downloading": status = pct === null ? tx(language, `Downloading update ${state.info.version}`, `Descargando la actualización ${state.info.version}`) : tx(language, `Downloading update ${state.info.version} (${pct}%)`, `Descargando la actualización ${state.info.version} (${pct}%)`); break;
    case "ready": status = gameRunning ? tx(language, `Version ${state.info.version} is ready. Restart after you close the game.`, `La versión ${state.info.version} está lista. Reiniciá cuando cierres el juego.`) : tx(language, `Version ${state.info.version} is ready to install.`, `La versión ${state.info.version} está lista para instalar.`); break;
    case "restarting": status = tx(language, "Restarting to finish the update", "Reiniciando para terminar la actualización"); break;
    case "error": status = state.stage === "download" ? tx(language, "Couldn't download the update.", "No se pudo descargar la actualización.") : tx(language, "Couldn't install the update.", "No se pudo instalar la actualización."); break;
  }

  const notes = "info" in state ? state.info.notes : "";
  const busy = state.kind === "checking" || state.kind === "downloading" || state.kind === "restarting";

  let action: ReactElement;
  if (state.kind === "available") action = <Button variant="primary" onClick={download}>{tx(language, "Download update", "Descargar actualización")}</Button>;
  else if (state.kind === "ready" || state.kind === "restarting") action = <Button variant="primary" disabled={gameRunning || state.kind === "restarting"} onClick={restart}>{tx(language, "Restart to update", "Reiniciar para actualizar")}</Button>;
  else if (state.kind === "error") action = <Button variant="primary" onClick={retry}>{tx(language, "Retry", "Reintentar")}</Button>;
  else action = <Button disabled={busy} onClick={check}>{state.kind === "checking" ? tx(language, "Checking", "Buscando") : tx(language, "Check for updates", "Buscar actualizaciones")}</Button>;

  return (
    <section className="group enter" style={{ "--i": 5 } as CSSProperties} aria-labelledby="g-updates">
      <h2 id="g-updates">{tx(language, "Updates", "Actualizaciones")}</h2>
      <div className="update-card" data-state={state.kind}>
        <span className="update-glyph" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            {state.kind === "uptodate" || state.kind === "ready" ? <path d="m5 12.5 4.5 4.5L19 7.5" /> : state.kind === "error" || state.kind === "unreachable" ? <path d="M12 7v6m0 4h.01" /> : <path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 20h14" />}
          </svg>
        </span>
        <span className="update-card-text">
          <b>Litoral Launcher <span className="mono-chip">{currentVersion ? `v${currentVersion}` : "\u2026"}</span>{"info" in state && <><span className="update-arrow" aria-hidden="true">{"\u2192"}</span><span className="mono-chip update-new">v{state.info.version}</span></>}</b>
          <small id="update-status" role="status" aria-live="polite" data-tone={state.kind === "error" ? "err" : undefined}>{status}</small>
          {(state.kind === "error" || state.kind === "unreachable") && <small className="form-err">{state.message}</small>}
          {state.kind === "downloading" && (
            <span className="update-bar" role="progressbar" aria-label={tx(language, "Update download", "Descarga de la actualización")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} data-indeterminate={pct === null || undefined}>
              <span style={{ width: `${pct ?? 100}%` }} />
            </span>
          )}
        </span>
        {action}
      </div>
      {notes && (
        <div className="row row-top">
          <span className="row-text">
            <b id="l-notes">{tx(language, "What's new", "Novedades")}</b>
            <pre className="update-notes" tabIndex={0} aria-labelledby="l-notes">{notes}</pre>
          </span>
        </div>
      )}
      <div className="row">
        <span className="row-text"><b>{tx(language, "Automatically download updates", "Descargar actualizaciones automáticamente")}</b><small>{tx(language, "Checks every few hours and downloads in the background. You choose when to restart.", "Busca cada unas horas y descarga en segundo plano. Vos elegís cuándo reiniciar.")}</small></span>
        <Toggle label={tx(language, "Automatically download updates", "Descargar actualizaciones automáticamente")} checked={settings.autoUpdate} onChange={(v) => updateSettings({ autoUpdate: v })} />
      </div>
    </section>
  );
}

function AboutGroup() {
  const { language } = useLanguage();
  return (
    <section className="group enter about" style={{ "--i": 6 } as CSSProperties} aria-labelledby="g-about">
      <h2 id="g-about">{tx(language, "About", "Acerca de")}</h2>
      <div className="about-card">
        <svg className="about-mark" viewBox="105 327 323 369" aria-hidden="true" fill="none">
          <path d="M111 511.5 H156 V645.5 H245 V690.5 H111 Z" fill="currentColor" />
          <path d="M200 422 H245 V556 H334 V601 H200 Z" fill="currentColor" />
          <path d="M289 333 H334 V466.5 H422 V511 H289 Z" fill="#d4ff00" />
        </svg>
        <span className="about-text">
          <b>{tx(language, "Made by Litoral Labs", "Hecho por Litoral Labs")}</b>
          <small>{tx(language, "We build websites, custom systems and automations from Paraná, Entre Ríos.", "Hacemos webs, sistemas a medida y automatizaciones desde Paraná, Entre Ríos.")}</small>
          <span className="about-links">
            <ExternalLink href="https://litoralabs.vexy.host/">litoralabs.vexy.host</ExternalLink>
            <ExternalLink href="https://www.instagram.com/litorallabs/">@litorallabs</ExternalLink>
          </span>
        </span>
      </div>
      <p className="about-legal">{tx(language, "Litoral Launcher is an independent project, not affiliated with Mojang or Microsoft. Minecraft is a trademark of Mojang Studios.", "Litoral Launcher es un proyecto independiente, sin relación con Mojang ni Microsoft. Minecraft es una marca de Mojang Studios.")}</p>
    </section>
  );
}
