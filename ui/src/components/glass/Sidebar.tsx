import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ComponentType, FormEvent, KeyboardEvent as ReactKeyEvent, ReactNode, SVGProps } from "react";
import { useHostedServers } from "../../hooks/useHostedServers";
import { useLauncher } from "../../hooks/useLauncher";
import { useOpenExternal } from "../../hooks/useOpenExternal";
import type { View } from "../../hooks/useLauncher";
import { ChevronUpDown, ConsoleIcon, ServerIcon, InstancesIcon, ModsIcon, FriendsIcon, CommunityIcon, PlayIcon, NewsIcon, PlusIcon, SettingsIcon } from "./Icons";
import { useLanguage, tx } from "../../lib/language";
import { DownloadsDialog, DownloadStatus } from "./DownloadStatus";
import { AppError, prefs } from "../../lib/ipc";
import { DEFAULT_LITORAL_SERVER } from "../../lib/litoral";
import { communityBadge } from "../../lib/community";
import { skinImage, skinReady } from "../../lib/skinImage";
import { OPEN_ACCOUNT_EVENT } from "../../lib/rust";

/** Turns a backend `code: detail` error into a sentence in the player's language. */
export function litoralMessage(language: ReturnType<typeof useLanguage>["language"], e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const app = e instanceof AppError;
  const code = app ? e.code : raw.split(":")[0]?.trim();
  const detail = !app && raw.includes(":") ? raw.slice(raw.indexOf(":") + 1).trim() : raw;
  switch (code) {
    case "auth_bad_credentials": return tx(language, "Wrong username or password.", "Usuario o contraseña incorrectos.");
    case "auth_rate_limited": return tx(language, "Too many attempts. Wait a minute and try again.", "Demasiados intentos. Esperá un minuto y probá de nuevo.");
    case "auth_session_expired": return tx(language, "Your session expired. Sign in again.", "Tu sesión venció. Iniciá sesión de nuevo.");
    default: return detail || tx(language, "Could not sign in.", "No se pudo iniciar sesión.");
  }
}

/** Arrow-key navigation for the account list (roving tabindex). */
function radioArrows(e: ReactKeyEvent<HTMLElement>) {
  if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
  const cur = items.indexOf(document.activeElement as HTMLButtonElement);
  if (cur < 0) return;
  e.preventDefault();
  const step = e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 1;
  items[(cur + step + items.length) % items.length]?.focus();
}

const NAV: Array<{ id: View; label: string; Icon: ComponentType<SVGProps<SVGSVGElement>> }> = [
  { id: "news", label: "News", Icon: NewsIcon },
  { id: "play", label: "Play", Icon: PlayIcon },
  { id: "instances", label: "Instances", Icon: InstancesIcon },
  { id: "mods", label: "Mods", Icon: ModsIcon },
  { id: "friends", label: "Friends", Icon: FriendsIcon },
  { id: "communities", label: "Communities", Icon: CommunityIcon },
  { id: "servers", label: "Servers", Icon: ServerIcon },
  { id: "settings", label: "Settings", Icon: SettingsIcon },
  { id: "console", label: "Console", Icon: ConsoleIcon },
];

/** 8x8 pixel face, stable per username. */
const PALETTES = [
  { skin: "#c68863", hair: "#3b2416", eye: "#4b3bb5" },
  { skin: "#e2b48c", hair: "#1f1a17", eye: "#2a7a4b" },
  { skin: "#a8714d", hair: "#6b3d1b", eye: "#274b8a" },
  { skin: "#f0c8a0", hair: "#b8742b", eye: "#3a3a3a" },
];

/** The real head (face plus hat layer) from a 64px skin sheet; the generated head stands in until it can be drawn. */
function SkinImageHead({ src, name, size, fallback }: { src: string; name: string; size: number; fallback: ReactNode }) {
  const { language } = useLanguage();
  const ref = useRef<HTMLCanvasElement>(null);
  const img = skinImage(src);
  const [ready, setReady] = useState(() => skinReady(img));
  useEffect(() => {
    if (ready) return;
    const done = () => setReady(skinReady(img));
    // It may have finished between the render and here.
    if (img.complete) return done();
    img.addEventListener("load", done);
    return () => img.removeEventListener("load", done);
  }, [img, ready]);
  // Before the paint: a decoded skin never shows an empty square.
  useLayoutEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (!ready || !ctx) return;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, 8, 8);
    ctx.drawImage(img, 8, 8, 8, 8, 0, 0, 8, 8);
    ctx.drawImage(img, 40, 8, 8, 8, 0, 0, 8, 8);
  }, [img, ready]);
  if (!ready) return <>{fallback}</>;
  return <canvas ref={ref} className="skin skin-real" width={8} height={8} style={{ width: size, height: size }} role="img" aria-label={tx(language, `${name} skin`, `Skin de ${name}`)} />;
}

export function SkinHead({ name, size = 36, skin }: { name: string; size?: number; skin?: string | null }) {
  const { language } = useLanguage();
  if (skin) return <SkinImageHead key={skin} src={skin} name={name} size={size} fallback={<SkinHead name={name} size={size} />} />;
  const seed = [...name].reduce((a, c) => a + c.charCodeAt(0), 0);
  const pal = PALETTES[seed % PALETTES.length] ?? PALETTES[0]!;
  const px: string[] = Array(64).fill(pal.skin);
  for (let x = 0; x < 8; x++) { px[x] = pal.hair; px[8 + x] = pal.hair; }
  [16, 23, 24, 31].forEach((i) => (px[i] = pal.hair));
  px[3 * 8 + 1] = "#ffffff"; px[3 * 8 + 2] = pal.eye;
  px[3 * 8 + 5] = pal.eye; px[3 * 8 + 6] = "#ffffff";
  px[4 * 8 + 3] = "#9a6a4f"; px[4 * 8 + 4] = "#9a6a4f";
  px[5 * 8 + 2] = "#7a3f33"; px[5 * 8 + 3] = "#7a3f33"; px[5 * 8 + 4] = "#7a3f33"; px[5 * 8 + 5] = "#7a3f33";
  return (
    <svg className="skin" width={size} height={size} viewBox="0 0 8 8" shapeRendering="crispEdges" role="img" aria-label={tx(language, `${name} skin`, `Skin de ${name}`)}>
      {px.map((c, i) => (
        <rect key={i} x={i % 8} y={Math.floor(i / 8)} width="1.02" height="1.02" fill={c} />
      ))}
    </svg>
  );
}

export const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;

function AccountMenu({ onClose }: { onClose: (refocus?: boolean) => void }) {
  const { accounts, setAccount, addAccount, litoral, litoralSkin, useLitoral, chooseLitoral, signInLitoral, signOutLitoral } = useLauncher();
  const openLink = useOpenExternal();
  const { language } = useLanguage();
  const [draft, setDraft] = useState("");
  const [server, setServer] = useState(() => prefs.loadLitoralServer() || DEFAULT_LITORAL_SERVER);
  const [advanced, setAdvanced] = useState(() => { const s = prefs.loadLitoralServer(); return s !== "" && s !== DEFAULT_LITORAL_SERVER; });
  const [user, setUser] = useState("");
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [loginErr, setLoginErr] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const errId = useId();

  useEffect(() => {
    // Signed out: the sign-in form takes the focus (autoFocus); signed in: the offline name box does.
    if (litoral) input.current?.focus();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      if (ref.current && !ref.current.contains(t) && !t.closest(".profile")) onClose(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose, litoral]);

  const valid = NAME_RE.test(draft.trim());
  const showErr = (touched || draft.length > 0) && !valid;
  const message = draft.trim() === "" ? tx(language, "Enter a username.", "Ingresá un nombre de usuario.") : tx(language, "Use 3-16 letters, numbers or underscore.", "Usá de 3 a 16 letras, números o guion bajo.");

  const doSignIn = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!user.trim() || !pass) {
      setLoginErr(tx(language, "Enter your username and password.", "Ingresá tu usuario y contraseña."));
      return;
    }
    setBusy(true);
    setLoginErr(null);
    try {
      await signInLitoral(advanced && server.trim() ? server : DEFAULT_LITORAL_SERVER, user, pass);
      setPass("");
      onClose();
    } catch (err) {
      setLoginErr(litoralMessage(language, err));
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!valid) {
      input.current?.focus();
      return;
    }
    addAccount(draft);
    setDraft("");
    onClose();
  };

  return (
    <div ref={ref} className="account-menu glass" role="dialog" aria-label={tx(language, "Accounts", "Cuentas")}>
      <p className="menu-cap">{tx(language, "Litoral account", "Cuenta Litoral")}</p>
      {litoral ? (
        <div className="menu-litoral">
          <button
            type="button"
            className="menu-row"
            data-on={useLitoral}
            aria-pressed={useLitoral}
            onClick={() => { chooseLitoral(true); onClose(); }}
          >
            <SkinHead name={litoral.name} size={22} skin={litoralSkin} />
            <span className="menu-litoral-text">
              <span>{litoral.name}</span>
              <small>{litoral.server}</small>
            </span>
          </button>
          <button
            type="button"
            className="menu-link"
            onClick={() => { void signOutLitoral(); }}
          >
            {tx(language, "Sign out", "Cerrar sesión")}
          </button>
        </div>
      ) : (
        <form onSubmit={doSignIn} className="menu-login" noValidate>
          <p className="field-hint">{tx(language, "Use the username and password you created on the Litoral website.", "Usá el usuario y la contraseña que creaste en la web de Litoral.")}</p>
          <input value={user} onChange={(e) => setUser(e.target.value)} placeholder={tx(language, "Username", "Usuario")} aria-label={tx(language, "Username", "Usuario")} spellCheck={false} autoComplete="username" autoFocus />
          <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} placeholder={tx(language, "Password", "Contraseña")} aria-label={tx(language, "Password", "Contraseña")} autoComplete="current-password" />
          {advanced && (
            <input value={server} onChange={(e) => setServer(e.target.value)} placeholder={tx(language, "Server address", "Dirección del servidor")} aria-label={tx(language, "Account server", "Servidor de cuentas")} spellCheck={false} autoComplete="off" />
          )}
          {loginErr && <p className="field-hint field-hint-err" role="alert">{loginErr}</p>}
          <button type="submit" className="menu-primary menu-primary-wide" disabled={busy}>{busy ? tx(language, "Signing in…", "Entrando…") : tx(language, "Sign in", "Entrar")}</button>
          <div className="menu-login-actions">
            <button type="button" className="menu-link" onClick={() => { void openLink(DEFAULT_LITORAL_SERVER + "/"); }}>{tx(language, "Create account", "Crear cuenta")}</button>
            <button type="button" className="menu-link" onClick={() => setAdvanced((a) => !a)}>{advanced ? tx(language, "Hide advanced", "Ocultar avanzado") : tx(language, "Advanced", "Avanzado")}</button>
          </div>
        </form>
      )}
      <p className="menu-cap" id={errId + "-cap"}>{tx(language, "Offline accounts", "Cuentas sin conexión")}</p>
      <div role="radiogroup" aria-labelledby={errId + "-cap"} onKeyDown={radioArrows}>
        {accounts.list.map((n) => (
          <button
            key={n}
            type="button"
            role="radio"
            aria-checked={n === accounts.active && !useLitoral}
            tabIndex={n === accounts.active ? 0 : -1}
            className="menu-row"
            data-on={n === accounts.active && !useLitoral}
            onClick={() => { chooseLitoral(false); setAccount(n); onClose(); }}
          >
            <SkinHead name={n} size={22} />
            <span>{n}</span>
          </button>
        ))}
      </div>
      <form onSubmit={submit} className="menu-add" noValidate>
        <input
          ref={input}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={tx(language, "New username", "Nuevo usuario")}
          aria-label={tx(language, "New offline username", "Nuevo usuario sin conexión")}
          aria-invalid={showErr || undefined}
          aria-describedby={errId}
          maxLength={16}
          spellCheck={false}
          autoComplete="off"
        />
        <button type="submit" className="menu-add-btn" aria-label={tx(language, "Add account", "Agregar cuenta")}>
          <PlusIcon width={16} height={16} />
        </button>
      </form>
      {showErr ? (
        <p id={errId} className="field-hint menu-err" role="alert">{message}</p>
      ) : (
        <p id={errId} className="field-hint">{tx(language, "3-16 letters, numbers or underscore.", "De 3 a 16 letras, números o guion bajo.")}</p>
      )}
    </div>
  );
}

export function Sidebar() {
  const { view, setView, job, accounts, launch, litoral, litoralSkin, friends, chatUnread, communities, communityInvites, useLitoral } = useLauncher();
  const { language } = useLanguage();
  const [open, setOpen] = useState(false);
  const [downloads, setDownloads] = useState(false);
  const who = useLitoral && litoral ? litoral.name : accounts.active;
  const profileBtn = useRef<HTMLButtonElement>(null);
  const communityNews = communityBadge(communities ?? [], communityInvites);
  const close = useCallback((refocus = true) => {
    setOpen(false);
    if (refocus) profileBtn.current?.focus();
  }, []);
  const running = launch.phase === "running";
  // "Open my profile" from a dialog or the Play screen (Rust instances need the Litoral account).
  useEffect(() => {
    const openMenu = () => setOpen(true);
    window.addEventListener(OPEN_ACCOUNT_EVENT, openMenu);
    return () => window.removeEventListener(OPEN_ACCOUNT_EVENT, openMenu);
  }, []);
  const hosting = useHostedServers().length > 0;

  return (
    <aside className="sidebar">
      <div className="sidebar-logo" aria-hidden="true">
        <img src="/mark.svg" alt="" width={64} height={72} />
      </div>

      <nav aria-label={tx(language, "Main", "Principal")} className="nav">
        {NAV.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            className="nav-item"
            data-active={view === id}
            aria-current={view === id ? "page" : undefined}
            data-nav={id}
            onClick={() => setView(id)}
          >
            <Icon width={19} height={19} />
            <span>{id === "news" ? tx(language, label, "Novedades") : id === "play" ? tx(language, label, "Jugar") : id === "instances" ? tx(language, label, "Instancias") : id === "mods" ? tx(language, label, "Mods") : id === "friends" ? tx(language, label, "Amigos") : id === "communities" ? tx(language, label, "Comunidades") : id === "servers" ? tx(language, label, "Servidores") : id === "settings" ? tx(language, label, "Configuración") : tx(language, label, "Consola")}</span>
            {id === "friends" && !!litoral && (friends?.incoming.length ?? 0) + chatUnread > 0 && <b className="nav-badge" aria-label={tx(language, "Friend requests and unread messages", "Solicitudes de amistad y mensajes sin leer")}>{(friends?.incoming.length ?? 0) + chatUnread}</b>}
            {id === "communities" && !!litoral && communityNews > 0 && <b className="nav-badge" aria-label={tx(language, "Community invitations and unread messages", "Invitaciones y mensajes sin leer de comunidades")}>{communityNews}</b>}
            {id === "servers" && hosting && <i className="nav-dot" aria-label={tx(language, "Server on", "Servidor encendido")} />}
            {id === "console" && running && <i className="nav-dot" aria-label={tx(language, "Game running", "Juego en ejecución")} />}
          </button>
        ))}
      </nav>

      {job && (
        <button type="button" className="dl-side" onClick={() => setDownloads(true)}>
          <DownloadStatus title={job.title.charAt(0).toUpperCase() + job.title.slice(1)} />
        </button>
      )}
      {downloads && <DownloadsDialog onClose={() => setDownloads(false)} />}

      <div className="profile-wrap">
        {open && <AccountMenu onClose={close} />}
        <button
          ref={profileBtn}
          type="button"
          className="profile"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {who ? <SkinHead name={who} skin={useLitoral && litoral ? litoralSkin : null} /> : <span className="skin skin-empty" aria-hidden="true" />}
          <span className="profile-text">
            <strong>{who || tx(language, "Sign in", "Iniciar sesión")}</strong>
            <span className="profile-state"><i data-online={useLitoral && litoral ? "true" : undefined} /> {useLitoral && litoral ? "Litoral" : who ? tx(language, "Offline", "Sin conexión") : tx(language, "No account", "Sin cuenta")}</span>
          </span>
          <ChevronUpDown className="profile-chev" />
        </button>
      </div>
    </aside>
  );
}
