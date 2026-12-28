import { useState, type CSSProperties } from "react";
import { Dialog } from "../components/glass/Glass";
import { PlayButton } from "../components/glass/PlayButton";
import { useHostedServers } from "../hooks/useHostedServers";
import { useLauncher } from "../hooks/useLauncher";
import { useNews } from "../hooks/useServer";
import { LOADER_LABEL } from "../lib/format";
import { isRust } from "../lib/rust";
import { ipc, toAppError } from "../lib/ipc";
import { copyText } from "../lib/clipboard";
import { useLanguage, tx } from "../lib/language";
import type { NewsItem } from "../lib/server";

/** Home: what is new, with the game one click away at the bottom. */
export function NewsView() {
  const { news, phase, retry } = useNews();
  const { selected, loading, setView } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const date = (s: number) => new Date(s * 1000).toLocaleDateString(language, { day: "numeric", month: "long" });
  const [first, ...rest] = news ?? [];
  // News is the first screen, so a server that outlived the launcher is told here too.
  const kept = useHostedServers().filter((s) => s.resumed);

  const [leaving, setLeaving] = useState<string | null>(null);
  // The backend only opens hosts it knows; a refused one stays in the dialog as text the player can copy.
  const [refused, setRefused] = useState<string | null>(null);
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);
  const leave = (url: string | null) => { setLeaving(url); setRefused(null); setCopied(null); };
  const openLeaving = async () => {
    if (!leaving) return;
    try {
      await ipc.openExternal(leaving);
      leave(null);
    } catch (e) {
      const a = toAppError(e);
      if (a.code === "external_cancelled") leave(null);
      else setRefused(a.message);
    }
  };
  const host = (url: string) => {
    try {
      return new URL(url).hostname;
    } catch {
      return null;
    }
  };
  const link = (item: NewsItem) => {
    const to = item.link?.startsWith("https://") ? host(item.link) : null;
    return to ? (
      <button type="button" className="btn news-link" onClick={() => leave(item.link)}>{t("Open link", "Abrir enlace")} ({to})</button>
    ) : null;
  };

  return (
    <div className="news-view">
      <header className="page-head">
        <h1 className="page-title">{t("News", "Novedades")}</h1>
        {phase === "offline" && (
          <p className="news-offline" role="status">
            {news ? t("Offline: showing what was saved.", "Sin conexión: se muestra lo guardado.") : t("Offline.", "Sin conexión.")}
            <button type="button" className="link" onClick={retry}>{t("Retry", "Reintentar")}</button>
          </p>
        )}
      </header>

      {kept.length > 0 && (
        <p className="news-kept" role="status">
          {kept.length === 1
            ? t(`Your server "${kept[0]!.name}" is still on.`, `Tu servidor "${kept[0]!.name}" sigue encendido.`)
            : t(`${kept.length} of your servers are still on.`, `${kept.length} servidores tuyos siguen encendidos.`)}
          <button type="button" className="link" onClick={() => setView("servers")}>{t("See in Servers", "Ver en Servidores")}</button>
        </p>
      )}

      <div className="news-scroll">
        {first ? (
          <>
            <article className="news-lead enter" style={{ "--i": 0 } as CSSProperties}>
              <time dateTime={new Date(first.createdAt * 1000).toISOString()}>{date(first.createdAt)}</time>
              <h2>{first.title}</h2>
              <p>{first.body}</p>
              {link(first)}
            </article>
            {rest.length > 0 && (
              <ol className="news-list" aria-label={t("Earlier news", "Anteriores")}>
                {rest.map((n, i) => (
                  <li key={n.id} className="enter" style={{ "--i": Math.min(i + 1, 5) } as CSSProperties}>
                    <time dateTime={new Date(n.createdAt * 1000).toISOString()}>{date(n.createdAt)}</time>
                    <details>
                      <summary>{n.title}</summary>
                      <p>{n.body}</p>
                      {link(n)}
                    </details>
                  </li>
                ))}
              </ol>
            )}
          </>
        ) : phase === "loading" ? (
          <div className="news-skeleton" role="status" aria-label={t("Loading news", "Cargando novedades")}><i /><i /><i /></div>
        ) : (
          <div className="news-empty">
            <p className="news-empty-title">{t("Nothing new yet", "Todavía no hay novedades")}</p>
            <p>{phase === "offline" ? t("Connect to the internet to see them. You can play without it.", "Conectate para verlas. Para jugar no hace falta.") : t("When there is something to tell, it will show up here.", "Cuando haya algo para contar, aparece acá.")}</p>
          </div>
        )}
      </div>

      <section className="news-dock glass" aria-label={t("Quick play", "Jugar ahora")}>
        {selected ? (
          <>
            <button type="button" className="news-instance" onClick={() => setView("play")} title={t("See the instance", "Ver la instancia")}>
              <strong>{selected.name}</strong>
              <span>v{selected.mcVersion} &middot; {isRust(selected) ? "Rust" : LOADER_LABEL[selected.loader]}</span>
            </button>
            <PlayButton instanceId={selected.id} />
          </>
        ) : (
          <>
            <span className="news-instance"><strong>{loading ? t("Loading instances", "Cargando instancias") : t("No instances yet", "Todavía no hay instancias")}</strong></span>
            {!loading && <button type="button" className="btn btn-primary" onClick={() => setView("instances")}>{t("Create instance", "Crear instancia")}</button>}
          </>
        )}
      </section>

      {leaving && (
        <Dialog
          title={t("Open this link?", "¿Abrir este enlace?")}
          onClose={() => leave(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => leave(null)}>{t("Cancel", "Cancelar")}</button>
              {refused
                ? <button type="button" className="btn btn-primary" onClick={() => void copyText(leaving).then((ok) => setCopied(ok ? "ok" : "fail"))}>{copied === "ok" ? t("Copied", "Copiado") : t("Copy link", "Copiar enlace")}</button>
                : <button type="button" className="btn btn-primary" onClick={() => void openLeaving()}>{t("Open", "Abrir")}</button>}
            </>
          }
        >
          <p>{t("It opens in your browser, on", "Se abre en tu navegador, en")} <strong>{host(leaving)}</strong></p>
          <p className="news-leaving-url" style={{ overflowWrap: "anywhere", userSelect: "text" }}>{leaving}</p>
          {refused && <p className="field-hint field-hint-err" role="alert">{refused}</p>}
          {copied === "fail" && <p className="field-hint field-hint-err" role="alert">{t("Could not copy. Select the link and copy it by hand.", "No se pudo copiar. Seleccioná el enlace y copialo a mano.")}</p>}
        </Dialog>
      )}
    </div>
  );
}
