import type { CSSProperties } from "react";
import { RamAdvice } from "../components/cf/RamAdvice";
import { InstanceCard } from "../components/glass/InstanceCard";
import { ArrowRight } from "../components/glass/Icons";
import { PlayButton } from "../components/glass/PlayButton";
import { RamSlider } from "../components/glass/RamSlider";
import { Scene } from "../components/glass/Scene";
import { useLauncher } from "../hooks/useLauncher";
import { LOADER_LABEL, formatLastPlayed, formatMods, formatPlaytime } from "../lib/format";
import { useLanguage, tx } from "../lib/language";
import { isRust } from "../lib/rust";

export function PlayView() {
  const { selected, instances, totalRamMb, setRam, launch, setView, loading, error, reload } = useLauncher();
  const { language } = useLanguage();

  if (loading) return <div className="state-note" role="status">{tx(language, "Loading instances", "Cargando instancias")}</div>;
  if (error) {
    return (
      <div className="state-note state-err" role="alert">
        <p>{tx(language, "Could not load instances.", "No se pudieron cargar las instancias.")} {error}</p>
        <button type="button" className="btn btn-primary" onClick={reload}>{tx(language, "Retry", "Reintentar")}</button>
      </div>
    );
  }
  if (!selected) {
    return (
      <div className="empty">
        <p className="empty-title">{tx(language, "No instances yet", "Todavía no hay instancias")}</p>
        <p className="empty-text">{tx(language, "Create your first instance to start playing.", "Creá tu primera instancia para empezar a jugar.")}</p>
        <button type="button" className="btn btn-primary" onClick={() => setView("instances")}>{tx(language, "Create instance", "Crear instancia")}</button>
      </div>
    );
  }

  const others = instances.filter((i) => i.id !== selected.id);
  const active = launch.phase !== "idle" && launch.instanceId === selected.id;

  return (
    <div className="play-view">
      <section className="hero enter" style={{ "--i": 0 } as CSSProperties} aria-label={tx(language, `${selected.name} instance`, `Instancia ${selected.name}`)}>
        <div className="hero-banner">
          <Scene key={selected.id} scene={selected.scene} className="hero-art" />
          <div className="hero-shade" />
          <div className="hero-copy">
            <p className="hero-eyebrow" title={selected.fullName}>{selected.fullName}</p>
            <h1 className="hero-title" title={selected.name}>{selected.name}</h1>
            <span className="pill">
              v{selected.mcVersion} &middot; {isRust(selected) ? "Rust" : LOADER_LABEL[selected.loader]}
              {!isRust(selected) && formatMods(selected.loader, selected.modCount, language) && <> &middot; {formatMods(selected.loader, selected.modCount, language)}</>}
            </span>
            <p className="hero-meta">
              {tx(language, "Playtime:", "Tiempo jugado:")} <b>{formatPlaytime(selected.playtimeMin)}</b>
              <i aria-hidden="true">&middot;</i>
              {tx(language, "Last played:", "Última vez:")} <b>{formatLastPlayed(selected.lastPlayedAt, language)}</b>
            </p>
          </div>
        </div>
        <div className="hero-bar">
          <div className="ram-col">
            {isRust(selected) ? (
              <p className="rt-note">
                <span className="rt-flag">{tx(language, "Experimental", "Experimental")}</span>
                {tx(language, "Rust client: no mods, no memory settings. Litoral account only.", "Cliente Rust: sin mods ni ajuste de memoria. Solo con cuenta Litoral.")}
              </p>
            ) : (
              <>
                <RamSlider
                  valueMb={selected.ramMb}
                  totalMb={totalRamMb}
                  disabled={active}
                  onChange={(mb) => setRam(selected.id, mb)}
                />
                <RamAdvice quiet key={selected.id} kind="instance" id={selected.id} currentMb={selected.ramMb} disabled={active} />
              </>
            )}
          </div>
          <PlayButton instanceId={selected.id} />
        </div>
      </section>

      <section className="shelf" aria-labelledby="shelf-h">
        <div className="shelf-head">
          <h2 id="shelf-h">{tx(language, "Installed Instances", "Instancias instaladas")}</h2>
          <button type="button" className="link" onClick={() => setView("instances")}>
            {tx(language, "View All", "Ver todas")} <ArrowRight />
          </button>
        </div>
        {others.length === 0 ? (
          <p className="shelf-empty">{tx(language, "This is your only instance. Create another from Instances.", "Esta es tu única instancia. Creá otra desde Instancias.")}</p>
        ) : (
          <div className="shelf-row">
            {others.map((i, n) => (
              <InstanceCard key={i.id} inst={i} index={n + 1} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
