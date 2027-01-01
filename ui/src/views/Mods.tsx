import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { BlockedDialog } from "../components/cf/BlockedDialog";
import { ModrinthDialog } from "../components/cf/ModrinthDialog";
import { ProjectDialog } from "../components/cf/ProjectDialog";
import { SourceTabs } from "../components/cf/SourceTabs";
import { ProjectLogo } from "../components/cf/ProjectLogo";
import { Button, Segmented } from "../components/glass/Glass";
import { AlertIcon, DownloadIcon, KeyIcon, ModsIcon, SearchIcon } from "../components/glass/Icons";
import { useLauncher } from "../hooks/useLauncher";
import { LOADER_LABEL, formatCount } from "../lib/format";
import { isJava } from "../lib/rust";
import { FALLBACK_VERSIONS, ipc, toAppError } from "../lib/ipc";
import { tx, useLanguage } from "../lib/language";
import type { CatalogSource, CfKind, CfProject, CfSort, Loader, MrProject } from "../lib/types";

type AnyProject = CfProject | MrProject;
const isMr = (p: AnyProject): p is MrProject => typeof p.id === "string";
const downloadsOf = (p: AnyProject) => (isMr(p) ? p.downloads : p.downloadCount);

const KIND_OPTIONS = [
  { value: "mods" as CfKind, label: "Mods" },
  { value: "modpacks" as CfKind, label: "Modpacks" },
  { value: "resourcepacks" as CfKind, label: "Resource packs" },
  { value: "shaders" as CfKind, label: "Shaders" },
];

const SORTS: Array<{ value: CfSort; label: string; es: string }> = [
  { value: "popularity", label: "Popular", es: "Popular" },
  { value: "updated", label: "Updated", es: "Actualizado" },
  { value: "name", label: "Name", es: "Nombre" },
];

const LOADERS: Array<Exclude<Loader, "vanilla">> = ["fabric", "quilt", "forge", "neoforge"];

type Search =
  | { status: "loading" }
  | { status: "nokey"; invalid: boolean }
  | { status: "error"; message: string }
  | { status: "ready"; projects: AnyProject[]; total: number; page: number; more: "idle" | "loading" | "error" };

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}

function ProjectCard({ p, i, onOpen }: { p: AnyProject; i: number; onOpen: () => void }) {
  const { language } = useLanguage();
  return (
    <button
      type="button"
      className="pcard enter"
      style={{ "--i": Math.min(i, 8) } as CSSProperties}
      aria-haspopup="dialog"
      onClick={onOpen}
    >
      <ProjectLogo url={p.logoUrl} name={p.name} />
      <span className="pcard-main">
        <strong title={p.name}>{p.name}</strong>
        <span className="pcard-by" title={p.author}>{tx(language, "by", "de")} {p.author}</span>
        <span className="pcard-sum clamp2">{p.summary}</span>
        <span className="pcard-meta">
          <span className="pcard-dl"><DownloadIcon width={13} height={13} />{formatCount(downloadsOf(p), language)}</span>
          {p.categories.slice(0, 2).map((c) => <span key={c} className="pcard-cat">{c}</span>)}
        </span>
      </span>
    </button>
  );
}

function Skeleton() {
  const { language } = useLanguage();
  return (
    <div className="pgrid" aria-busy="true" aria-label={tx(language, "Loading results", "Cargando resultados")}>
      {Array.from({ length: 6 }, (_, n) => (
        <div key={n} className="pcard skel" aria-hidden="true">
          <span className="plogo skel-block" style={{ width: 48, height: 48 }} />
          <span className="pcard-main">
            <span className="skel-block" style={{ width: "62%", height: 15 }} />
            <span className="skel-block" style={{ width: "34%", height: 11 }} />
            <span className="skel-block" style={{ width: "92%", height: 11 }} />
            <span className="skel-block" style={{ width: "70%", height: 11 }} />
          </span>
        </div>
      ))}
    </div>
  );
}

export function ModsView() {
  const { instances: all, selected: picked, select, cfConnected, setCfConnected } = useLauncher();
  // Rust instances take no mods: they never show up as a target.
  const instances = all.filter(isJava);
  const selected = picked && isJava(picked) ? picked : instances[0] ?? null;
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const [kind, setKind] = useState<CfKind>("mods");
  const [query, setQuery] = useState("");
  const dq = useDebounced(query, 350);
  const [sort, setSort] = useState<CfSort>("popularity");
  const [modVersion, setModVersion] = useState(selected?.mcVersion ?? "");
  const [modLoader, setModLoader] = useState<"" | Exclude<Loader, "vanilla">>(
    selected && selected.loader !== "vanilla" ? selected.loader : "",
  );
  const [packVersion, setPackVersion] = useState("");
  const [search, setSearch] = useState<Search>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState<CatalogSource>("curseforge");
  const [open, setOpen] = useState<AnyProject | null>(null);
  const [blockedFor, setBlockedFor] = useState<string | null>(null);
  const req = useRef(0);

  // Mods, resource packs and shaders go into an instance; only mods depend on a loader.
  const isMods = kind !== "modpacks";
  const usesLoader = kind === "mods";
  const version = isMods ? modVersion : packVersion;
  const loader = usesLoader ? modLoader : "";
  const noun = { mods: t("mods", "mods"), modpacks: t("modpacks", "modpacks"), resourcepacks: t("resource packs", "paquetes de recursos"), shaders: t("shaders", "shaders") }[kind];
  const versions = [...new Set([...(version ? [version] : []), ...FALLBACK_VERSIONS])];
  const vanillaTarget = usesLoader && selected?.loader === "vanilla";

  const onTarget = (id: string) => {
    select(id);
    const inst = instances.find((i) => i.id === id);
    if (!inst) return;
    setModVersion(inst.mcVersion);
    setModLoader(inst.loader === "vanilla" ? "" : inst.loader);
  };

  useEffect(() => {
    if (source === "curseforge" && cfConnected === null) {
      setSearch({ status: "loading" });
      return;
    }
    if (source === "curseforge" && cfConnected === false) {
      setSearch({ status: "nokey", invalid: false });
      return;
    }
    const id = ++req.current;
    setSearch({ status: "loading" });
    const find = source === "modrinth" ? ipc.mrSearch : ipc.cfSearch;
    find({ kind, query: dq, mcVersion: version || undefined, loader: loader || undefined, sort, page: 0 })
      .then(
        (r) => id === req.current && setSearch({ status: "ready", projects: r.projects, total: r.total, page: 0, more: "idle" }),
        (e) => {
          if (id !== req.current) return;
          const err = toAppError(e);
          if (err.code === "curseforge_key_missing") setCfConnected(false);
          else if (err.code === "curseforge_key_invalid") setSearch({ status: "nokey", invalid: true });
          else setSearch({ status: "error", message: err.message });
        },
      );
  }, [source, cfConnected, kind, dq, version, loader, sort, attempt, setCfConnected]);

  const loadMore = () => {
    if (search.status !== "ready" || search.more === "loading") return;
    const next = search.page + 1;
    const id = ++req.current;
    setSearch({ ...search, more: "loading" });
    (source === "modrinth" ? ipc.mrSearch : ipc.cfSearch)({ kind, query: dq, mcVersion: version || undefined, loader: loader || undefined, sort, page: next })
      .then(
        (r) =>
          id === req.current &&
          setSearch((cur) => {
            if (cur.status !== "ready") return cur;
            const seen = new Set(cur.projects.map((p) => p.id));
            return { ...cur, projects: [...cur.projects, ...r.projects.filter((p) => !seen.has(p.id))], total: r.total, page: next, more: "idle" };
          }),
        () => id === req.current && setSearch((cur) => (cur.status === "ready" ? { ...cur, more: "error" } : cur)),
      );
  };

  return (
    <div className="page">
      <header className="page-head enter" style={{ "--i": 0 } as CSSProperties}>
        <div>
          <h1 className="page-title">Mods</h1>
          <p className="page-sub">{source === "modrinth" ? t("Modrinth catalog", "Catálogo de Modrinth") : t("CurseForge catalog", "Catálogo de CurseForge")}</p>
        </div>
        <div className="page-actions">
          <Segmented label={t("Catalog type", "Tipo de catálogo")} value={kind} options={KIND_OPTIONS} onChange={setKind} />
        </div>
      </header>

      <SourceTabs value={source} onChange={(v) => { setSource(v); setOpen(null); }} />

      {(source === "modrinth" || cfConnected !== false) && (
        <div className="cf-tools enter" style={{ "--i": 1 } as CSSProperties}>
          <div className="cf-bar">
            <label className="cf-search">
              <SearchIcon width={16} height={16} />
              <input
                className="input"
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t(`Search ${noun}`, `Buscar ${noun}`)}
                aria-label={t(`Search ${noun}`, `Buscar ${noun}`)}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="cf-filter cf-filter-sort">
              <span>{t("Sort by", "Ordenar por")}</span>
              <select className="input" value={sort} aria-label={t("Sort by", "Ordenar por")} onChange={(e) => setSort(e.target.value as CfSort)}>
                {SORTS.map((s) => <option key={s.value} value={s.value}>{t(s.label, s.es)}</option>)}
              </select>
            </label>
          </div>
          <div className="cf-filters">
            {isMods && (
              <label className="cf-filter cf-filter-inst">
                <span>{t("Install to", "Instalar en")}</span>
                <select
                  className="input"
                  value={selected?.id ?? ""}
                  aria-label={t("Target instance", "Instancia de destino")}
                  disabled={instances.length === 0}
                  onChange={(e) => onTarget(e.target.value)}
                >
                  {instances.length === 0 && <option value="">{t("No instances", "Sin instancias")}</option>}
                  {instances.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
                </select>
              </label>
            )}
            <label className="cf-filter">
              <span>Minecraft</span>
              <select
                className="input"
                value={version}
                aria-label={t("Minecraft version", "Versión de Minecraft")}
                onChange={(e) => (isMods ? setModVersion(e.target.value) : setPackVersion(e.target.value))}
              >
                <option value="">{t("Any version", "Cualquier versión")}</option>
                {versions.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
            </label>
            {usesLoader && (
              <label className="cf-filter">
                <span>{t("Loader", "Loader")}</span>
                <select className="input" value={modLoader} aria-label={t("Loader", "Loader")} onChange={(e) => setModLoader(e.target.value as typeof modLoader)}>
                  <option value="">{t("Any loader", "Cualquier loader")}</option>
                  {LOADERS.map((l) => <option key={l} value={l}>{LOADER_LABEL[l]}</option>)}
                </select>
              </label>
            )}
          </div>
          {vanillaTarget && (
            <p className="cf-note" role="status">
              <AlertIcon width={14} height={14} />
              {selected?.name} is Vanilla, so mods cannot be installed into it. Pick a Fabric, Quilt, Forge or NeoForge instance.
            </p>
          )}
          {isMods && instances.length === 0 && (
            <p className="cf-note" role="status">
              <AlertIcon width={14} height={14} /> Create an instance in Instances to install mods.
            </p>
          )}
        </div>
      )}

      {search.status === "nokey" && (
        <section className="mods-empty enter" style={{ "--i": 2 } as CSSProperties}>
          <div className="mods-empty-ico"><KeyIcon width={30} height={30} strokeWidth={1.3} /></div>
          <h2>{t("The catalog is not available right now", "El catálogo no está disponible ahora")}</h2>
          <p>{t("The catalog comes from the Litoral service. Check your connection and try again in a moment.", "El catálogo viene del servicio de Litoral. Revisá tu conexión y probá de nuevo en un momento.")}</p>
          <Button variant="primary" onClick={() => { setCfConnected(true); setAttempt((n) => n + 1); }}>{t("Try again", "Reintentar")}</Button>
        </section>
      )}

      {search.status === "loading" && <Skeleton />}

      {search.status === "error" && (
        <section className="mods-empty enter" role="alert">
          <div className="mods-empty-ico"><AlertIcon width={30} height={30} strokeWidth={1.3} /></div>
          <h2>{t("Could not load the catalog", "No se pudo cargar el catálogo")}</h2>
          <p>{search.message}</p>
          <Button onClick={() => setAttempt((n) => n + 1)}>{t("Retry", "Reintentar")}</Button>
        </section>
      )}

      {search.status === "ready" && search.projects.length === 0 && (
        <section className="mods-empty enter">
          <div className="mods-empty-ico"><ModsIcon width={30} height={30} strokeWidth={1.3} /></div>
          <h2>{dq ? `Nothing found for "${dq}"` : `No ${noun} found`}</h2>
          <p>Try a shorter search{version ? ", or set the Minecraft version to Any" : ""}.</p>
        </section>
      )}

      {search.status === "ready" && search.projects.length > 0 && (
        <>
          <p className="cf-count" role="status">
            {t("Showing", "Mostrando")} {search.projects.length} {t("of", "de")} {search.total.toLocaleString(language === "es" ? "es-AR" : "en-US")} {noun}
          </p>
          <div className="pgrid">
            {search.projects.map((p, n) => (
              <ProjectCard key={p.id} p={p} i={n} onOpen={() => setOpen(p)} />
            ))}
          </div>
          {search.projects.length < search.total && (
            <div className="cf-more">
              {search.more === "error" && (
                <p className="form-err" role="alert">{t("Could not load more results.", "No se pudieron cargar más resultados.")}</p>
              )}
              <Button disabled={search.more === "loading"} onClick={loadMore}>
                {search.more === "loading" ? t("Loading", "Cargando") : search.more === "error" ? t("Retry", "Reintentar") : t("Load more", "Cargar más")}
              </Button>
            </div>
          )}
        </>
      )}

      {open && isMr(open) && (
        <ModrinthDialog
          key={open.id}
          project={open}
          kind={kind}
          mcVersion={packVersion}
          onClose={() => setOpen(null)}
        />
      )}
      {open && !isMr(open) && (
        <ProjectDialog
          key={open.id}
          project={open}
          kind={kind}
          mcVersion={packVersion}
          onClose={() => setOpen(null)}
          onBlocked={(id) => { setOpen(null); setBlockedFor(id); }}
        />
      )}
      {blockedFor && <BlockedDialog instanceId={blockedFor} onClose={() => setBlockedFor(null)} />}
    </div>
  );
}
