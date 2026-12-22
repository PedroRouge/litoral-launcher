import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ComponentType, FormEvent, KeyboardEvent as ReactKeyEvent, SVGProps } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import type { View } from "../../hooks/useLauncher";
import { ChevronUpDown, ConsoleIcon, CubeIcon, InstancesIcon, ModsIcon, PlayIcon, PlusIcon, SettingsIcon } from "./Icons";
import { useLanguage, tx } from "../../lib/language";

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
  { id: "play", label: "Play", Icon: PlayIcon },
  { id: "instances", label: "Instances", Icon: InstancesIcon },
  { id: "mods", label: "Mods", Icon: ModsIcon },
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

export function SkinHead({ name, size = 36 }: { name: string; size?: number }) {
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
    <svg className="skin" width={size} height={size} viewBox="0 0 8 8" shapeRendering="crispEdges" role="img" aria-label={`${name} skin`}>
      {px.map((c, i) => (
        <rect key={i} x={i % 8} y={Math.floor(i / 8)} width="1.02" height="1.02" fill={c} />
      ))}
    </svg>
  );
}

const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;

function AccountMenu({ onClose }: { onClose: (refocus?: boolean) => void }) {
  const { accounts, setAccount, addAccount } = useLauncher();
  const { language } = useLanguage();
  const [draft, setDraft] = useState("");
  const [touched, setTouched] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const errId = useId();

  useEffect(() => {
    input.current?.focus();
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
  }, [onClose]);

  const valid = NAME_RE.test(draft.trim());
  const showErr = (touched || draft.length > 0) && !valid;
  const message = draft.trim() === "" ? tx(language, "Enter a username.", "Ingresá un nombre de usuario.") : tx(language, "Use 3-16 letters, numbers or underscore.", "Usá de 3 a 16 letras, números o guion bajo.");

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
    <div ref={ref} className="account-menu glass" role="dialog" aria-label={tx(language, "Offline accounts", "Cuentas sin conexión")}>
      <p className="menu-cap" id={errId + "-cap"}>{tx(language, "Offline accounts", "Cuentas sin conexión")}</p>
      <div role="radiogroup" aria-labelledby={errId + "-cap"} onKeyDown={radioArrows}>
        {accounts.list.map((n) => (
          <button
            key={n}
            type="button"
            role="radio"
            aria-checked={n === accounts.active}
            tabIndex={n === accounts.active ? 0 : -1}
            className="menu-row"
            data-on={n === accounts.active}
            onClick={() => { setAccount(n); onClose(); }}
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
  const { view, setView, accounts, launch } = useLauncher();
  const { language } = useLanguage();
  const [open, setOpen] = useState(false);
  const profileBtn = useRef<HTMLButtonElement>(null);
  const close = useCallback((refocus = true) => {
    setOpen(false);
    if (refocus) profileBtn.current?.focus();
  }, []);
  const running = launch.phase === "running";

  return (
    <aside className="sidebar">
      <div className="sidebar-logo" aria-hidden="true">
        <CubeIcon width={72} height={72} strokeWidth={1.25} />
      </div>

      <nav aria-label="Main" className="nav">
        {NAV.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            className="nav-item"
            data-active={view === id}
            aria-current={view === id ? "page" : undefined}
            onClick={() => setView(id)}
          >
            <Icon width={19} height={19} />
            <span>{id === "play" ? tx(language, label, "Jugar") : id === "instances" ? tx(language, label, "Instancias") : id === "mods" ? tx(language, label, "Mods") : id === "settings" ? tx(language, label, "Configuración") : tx(language, label, "Consola")}</span>
            {id === "console" && running && <i className="nav-dot" aria-label={tx(language, "Game running", "Juego en ejecución")} />}
          </button>
        ))}
      </nav>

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
          <SkinHead name={accounts.active} />
          <span className="profile-text">
            <strong>{accounts.active}</strong>
            <span className="profile-state"><i /> {tx(language, "Offline", "Sin conexión")}</span>
          </span>
          <ChevronUpDown className="profile-chev" />
        </button>
      </div>
    </aside>
  );
}
