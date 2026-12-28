import { useState } from "react";
import type { FormEvent } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { useOpenExternal } from "../../hooks/useOpenExternal";
import { useLanguage, tx } from "../../lib/language";
import { DEFAULT_LITORAL_SERVER } from "../../lib/litoral";
import { NAME_RE, litoralMessage } from "./Sidebar";

/** Full-window first screen: nobody can reach the launcher without a Litoral account or an offline name. */
export function Welcome() {
  const { signInLitoral, addAccount } = useLauncher();
  const openLink = useOpenExternal();
  const { language } = useLanguage();
  const [user, setUser] = useState("");
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [loginErr, setLoginErr] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [touched, setTouched] = useState(false);

  const validName = NAME_RE.test(name.trim());
  const nameErr = touched && !validName;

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
      await signInLitoral(DEFAULT_LITORAL_SERVER, user, pass);
    } catch (err) {
      setLoginErr(litoralMessage(language, err));
      setBusy(false);
    }
  };

  const doOffline = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (validName) addAccount(name);
  };

  return (
    <main className="welcome" aria-labelledby="welcome-title">
      <div className="welcome-intro">
        <img src="/mark.svg" alt="" width={72} height={81} />
        <h1 id="welcome-title" className="hero-title">
          <span className="ln">{tx(language, "Welcome to", "Bienvenido a")}</span>
          <span className="ln">Litoral Launcher</span>
        </h1>
        <p>{tx(language, "Choose how you want to play. You can change it any time from the account menu.", "Elegí cómo querés jugar. Lo podés cambiar cuando quieras desde el menú de cuenta.")}</p>
      </div>

      <div className="welcome-cards">
        <form className="welcome-card" onSubmit={doSignIn} noValidate>
          <h2>{tx(language, "Litoral account", "Cuenta Litoral")}</h2>
          <p className="field-hint">{tx(language, "Your skin and your friends travel with you. Use the username and password you created on the Litoral website.", "Tu skin y tus amigos te acompañan. Usá el usuario y la contraseña que creaste en la web de Litoral.")}</p>
          <input className="input" value={user} onChange={(e) => setUser(e.target.value)} placeholder={tx(language, "Username", "Usuario")} aria-label={tx(language, "Username", "Usuario")} spellCheck={false} autoComplete="username" autoFocus />
          <input className="input" type="password" value={pass} onChange={(e) => setPass(e.target.value)} placeholder={tx(language, "Password", "Contraseña")} aria-label={tx(language, "Password", "Contraseña")} autoComplete="current-password" />
          {loginErr && <p className="field-hint field-hint-err" role="alert">{loginErr}</p>}
          <button type="submit" className="btn btn-primary welcome-btn" disabled={busy}>{busy ? tx(language, "Signing in…", "Entrando…") : tx(language, "Sign in", "Entrar")}</button>
          <button type="button" className="menu-link" onClick={() => { void openLink(DEFAULT_LITORAL_SERVER + "/"); }}>{tx(language, "Create an account", "Crear una cuenta")}</button>
        </form>

        <form className="welcome-card" onSubmit={doOffline} noValidate>
          <h2>{tx(language, "Offline account", "Cuenta sin conexión")}</h2>
          <p className="field-hint">{tx(language, "Just pick a name and play. It stays on this computer, with no skin sync and no friends.", "Elegí un nombre y jugá. Queda solo en esta computadora, sin skin sincronizada ni amigos.")}</p>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={tx(language, "Username", "Nombre de usuario")} aria-label={tx(language, "Offline username", "Nombre de usuario sin conexión")} aria-invalid={nameErr || undefined} maxLength={16} spellCheck={false} autoComplete="off" />
          {nameErr
            ? <p className="field-hint field-hint-err" role="alert">{name.trim() === "" ? tx(language, "Enter a username.", "Ingresá un nombre de usuario.") : tx(language, "Use 3-16 letters, numbers or underscore.", "Usá de 3 a 16 letras, números o guion bajo.")}</p>
            : <p className="field-hint">{tx(language, "3-16 letters, numbers or underscore.", "De 3 a 16 letras, números o guion bajo.")}</p>}
          <button type="submit" className="btn welcome-btn">{tx(language, "Continue offline", "Continuar sin conexión")}</button>
        </form>
      </div>
    </main>
  );
}
