import { useEffect, useRef, useState } from "react";
import type { CSSProperties, FormEvent } from "react";
import { JoinDialog } from "../components/cf/JoinDialog";
import { Button } from "../components/glass/Glass";
import { TunnelRelink } from "../components/cf/TunnelRelink";
import { InviteLinks, PasteInvite } from "../components/invite/InviteLinks";
import { SkinHead } from "../components/glass/Sidebar";
import { useLauncher } from "../hooks/useLauncher";
import { findSkin } from "../lib/friendSkin";
import { ipc, toAppError } from "../lib/ipc";
import { activityText } from "../lib/activity";
import { tx, useLanguage } from "../lib/language";
import { usePolling } from "../lib/lightMode";
import type { Friend, GameInvite } from "../lib/types";

type Note = { tone: "ok" | "err"; text: string } | null;

/** Short copy for the errors people can actually hit; anything else shows the server's own text. */
function friendly(language: ReturnType<typeof useLanguage>["language"], code: string | null, fallback: string): string {
  const t = (en: string, es: string) => tx(language, en, es);
  switch (code) {
    case "user_not_found": return t("No one has that username.", "No existe un usuario con ese nombre.");
    case "self": return t("That is you.", "Ese sos vos.");
    case "already_friends": return t("You are already friends.", "Ya son amigos.");
    case "already_requested": return t("You already sent a request to that player.", "Ya le mandaste una solicitud a ese jugador.");
    case "friend_limit": return t("Your friends list is full.", "Tu lista de amigos está llena.");
    case "bad_username": return t("Usernames have 3 to 16 letters, numbers or underscores.", "Los nombres tienen de 3 a 16 letras, números o guiones bajos.");
    case "auth_session_expired": return t("Your session expired. Sign out and sign in again.", "Tu sesión venció. Cerrá sesión y volvé a entrar.");
    case "bad_port": return t("Type the port the game shows after \"Open to LAN\" (a number between 1024 and 65535).", "Escribí el puerto que muestra el juego al \"Abrir a LAN\" (un número entre 1024 y 65535).");
    case "signed_out": return t("Sign in with your Litoral account first.", "Primero entrá con tu cuenta Litoral.");
    case "link_timeout": return t("The tunnel was not approved in time. Try again.", "No se aprobó el túnel a tiempo. Probá de nuevo.");
    case "link_rejected": return t("The tunnel was not approved.", "No se aprobó el túnel.");
    case "not_friends": return t("You can only invite your friends.", "Solo podés invitar a tus amigos.");
    case "auth_rate_limited": return t("Too many requests. Wait a few minutes.", "Demasiadas solicitudes. Esperá unos minutos.");
    default: return fallback;
  }
}

function lastSeen(language: ReturnType<typeof useLanguage>["language"], seconds: number | null): string {
  if (!seconds) return tx(language, "Offline", "Desconectado");
  const mins = Math.max(1, Math.round((Date.now() / 1000 - seconds) / 60));
  if (mins < 60) return tx(language, `Last seen ${mins} min ago`, `Visto hace ${mins} min`);
  const hours = Math.round(mins / 60);
  if (hours < 48) return tx(language, `Last seen ${hours} h ago`, `Visto hace ${hours} h`);
  return tx(language, `Last seen ${Math.round(hours / 24)} days ago`, `Visto hace ${Math.round(hours / 24)} días`);
}

function FriendRow({ f, onRemove, onInvite, onJoin, onChat, unread }: { f: Friend; onRemove: () => void; onInvite?: () => void; onJoin?: () => void; onChat?: () => void; unread?: number }) {
  const { language } = useLanguage();
  const status = !f.online ? "offline" : f.status === "away" ? "away" : "online";
  const sub = f.online
    ? (f.activity && activityText(f.activity, language)) ?? (f.joinable ? tx(language, "Hosting a game", "Alojando una partida") : status === "away" ? tx(language, "Away", "Ausente") : tx(language, "Online", "En línea"))
    : lastSeen(language, f.lastSeen);
  return (
    <li className="friend-row" data-off={!f.online}>
      <SkinHead name={f.username} size={38} skin={f.skin} />
      <span className="friend-main">
        <span className="friend-name">{f.username}</span>
        <span className="friend-sub">{sub}</span>
      </span>
      <i className="friend-dot" data-s={status} aria-hidden="true" />
      {onChat && (
        <Button onClick={onChat} data-chat={f.username} aria-label={tx(language, `Chat with ${f.username}`, `Chat con ${f.username}`)}>
          Chat{unread ? <span className="chat-badge" aria-label={tx(language, `${unread} unread`, `${unread} sin leer`)}>{unread}</span> : null}
        </Button>
      )}
      {onJoin && f.online && f.joinable && <Button variant="primary" onClick={onJoin} aria-label={tx(language, `Join ${f.username}`, `Unirme a ${f.username}`)}>{tx(language, "Join", "Unirme")}</Button>}
      {onInvite && f.online && <Button variant={f.joinable ? undefined : "primary"} onClick={onInvite}>{tx(language, "Invite", "Invitar")}</Button>}
      <Button variant="ghost" onClick={onRemove} aria-label={tx(language, `Remove ${f.username}`, `Quitar a ${f.username}`)}>
        {tx(language, "Remove", "Quitar")}
      </Button>
    </li>
  );
}

export function FriendsView() {
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  const { litoral, friends, refreshFriends, setView, openChat, unreadBy: unread } = useLauncher();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [loaded, setLoaded] = useState(friends !== null);
  const input = useRef<HTMLInputElement>(null);
  const [port, setPort] = useState("");
  const [address, setAddress] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [relink, setRelink] = useState(false);
  const [invites, setInvites] = useState<GameInvite[]>([]);
  const [joining, setJoining] = useState<string | null>(null);
  /** The LAN port read from the running game; null when none is open. */
  const [detected, setDetected] = useState<string | null>(null);
  const lastDetected = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    const apply = (n: number | null) => {
      if (!alive) return;
      const next = n ? String(n) : null;
      const before = lastDetected.current;
      lastDetected.current = next;
      setDetected(next);
      // A closed world takes back only the port that was filled in for the player.
      setPort((cur) => next ?? (cur === before ? "" : cur));
    };
    void ipc.lanPort().then(apply, () => undefined);
    const off = ipc.onLanPort(apply);
    return () => { alive = false; off(); };
  }, []);

  // Invitations from friends are checked while this tab is open.
  useEffect(() => {
    if (!litoral) return;
    let alive = true;
    if (!document.hidden) void ipc.gameInvites().then((list) => alive && setInvites(list), () => undefined);
    return () => { alive = false; };
  }, [litoral]);
  usePolling(() => { void ipc.gameInvites().then(setInvites, () => undefined); }, 15_000, !!litoral);

  /** What happened with the tunnel; shown under the port field so nothing jumps. */
  const [shareNote, setShareNote] = useState<Note>(null);
  const portOk = /^\d+$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535;
  const portBad = port.length >= 4 && !portOk;

  const share = async (e?: FormEvent) => {
    e?.preventDefault();
    const n = Number(port);
    if (sharing) return;
    if (!portOk) {
      setShareNote({ tone: "err", text: t("Use the port the game shows, a number from 1024 to 65535.", "Usá el puerto que muestra el juego: un número de 1024 a 65535.") });
      return;
    }
    setSharing(true);
    setRelink(false);
    setShareNote({ tone: "ok", text: t("Opening the tunnel… the first time, approve it in the browser that opens.", "Abriendo el túnel… la primera vez, aprobalo en el navegador que se abre.") });
    try {
      const addr = await ipc.worldShare(n);
      setAddress(addr);
      const copied = await copy(addr, true);
      setShareNote({ tone: "ok", text: copied
        ? t("Your world is open and the IP is copied. Invite your friends below or send them the IP.", "Tu mundo está abierto y la IP está copiada. Invitá a tus amigos abajo o pasales la IP.")
        : t("Your world is open. Invite your friends below.", "Tu mundo está abierto. Invitá a tus amigos abajo.") });
    } catch (err) {
      const a = toAppError(err);
      setAddress(null);
      setRelink(a.code === "tunnel_invalid_key");
      setShareNote(a.code === "tunnel_invalid_key" ? null : { tone: "err", text: friendly(language, a.code, a.message) });
    } finally {
      setSharing(false);
    }
  };

  /** Clipboard with a fallback, because some webviews refuse `navigator.clipboard`. Says whether it worked. */
  const copy = async (text: string, quiet = false): Promise<boolean> => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      const box = document.createElement("textarea");
      box.value = text;
      box.style.position = "fixed";
      box.style.opacity = "0";
      document.body.appendChild(box);
      box.select();
      try { ok = document.execCommand("copy"); } catch { ok = false; }
      box.remove();
    }
    if (!quiet) {
      setNote(ok
        ? { tone: "ok", text: t("IP copied. Send it to your friends: Multiplayer > Add Server.", "IP copiada. Pasásela a tus amigos: Multijugador > Añadir servidor.") }
        : { tone: "err", text: t("Could not copy. Select the address and copy it by hand.", "No se pudo copiar. Seleccioná la dirección y copiala a mano.") });
    }
    return ok;
  };

  useEffect(() => {
    if (!litoral) return;
    refreshFriends().then(() => setLoaded(true), (e) => setNote({ tone: "err", text: friendly(language, toAppError(e).code, toAppError(e).message) }));
    // reload when opening the tab; language only affects the copy
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [litoral]);

  const run = async (job: () => Promise<string | void>, okText?: string) => {
    setBusy(true);
    setNote(null);
    try {
      const r = await job();
      await refreshFriends();
      setNote({ tone: "ok", text: typeof r === "string" && r ? r : okText ?? "" });
      return true;
    } catch (e) {
      const err = toAppError(e);
      setNote({ tone: "err", text: friendly(language, err.code, err.message) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const who = name.trim();
    if (!who || busy) return;
    const ok = await run(async () => {
      const status = await ipc.friendsRequest(who);
      return status === "accepted"
        ? t(`You and ${who} are now friends.`, `Ahora vos y ${who} son amigos.`)
        : t(`Request sent to ${who}.`, `Solicitud enviada a ${who}.`);
    });
    if (ok) setName("");
    input.current?.focus();
  };

  if (!litoral) {
    return (
      <div className="page">
        <header className="page-head enter" style={{ "--i": 0 } as CSSProperties}>
          <div>
            <h1 className="page-title">{t("Friends", "Amigos")}</h1>
            <p className="page-sub">{t("See who is online and what they are playing", "Mirá quién está conectado y a qué juega")}</p>
          </div>
        </header>
        <section className="mods-empty enter" style={{ "--i": 1 } as CSSProperties}>
          <h2>{t("Friends need a Litoral account", "Los amigos necesitan una cuenta Litoral")}</h2>
          <p>{t("Offline names cannot have friends. Sign in with your Litoral account to add people and see when they play.", "Los nombres sin conexión no pueden tener amigos. Entrá con tu cuenta Litoral para agregar gente y ver cuándo juega.")}</p>
          <Button variant="primary" onClick={() => setView("settings")}>{t("Go to Settings", "Ir a Configuración")}</Button>
        </section>
        <section className="friends-group">
          <h2>{t("Paste an invitation", "Pegá una invitación")}</h2>
          <PasteInvite />
        </section>
      </div>
    );
  }

  const list = friends?.friends ?? [];
  const online = list.filter((f) => f.online);
  const offline = list.filter((f) => !f.online);
  const incoming = friends?.incoming ?? [];
  const outgoing = friends?.outgoing ?? [];
  const empty = loaded && list.length === 0 && incoming.length === 0 && outgoing.length === 0;

  return (
    <div className="page">
      <header className="page-head enter" style={{ "--i": 0 } as CSSProperties}>
        <div>
          <h1 className="page-title">{t("Friends", "Amigos")}</h1>
          <p className="page-sub">
            {loaded ? t(`${online.length} online of ${list.length}`, `${online.length} en línea de ${list.length}`) : t("Loading…", "Cargando…")}
          </p>
        </div>
      </header>

      <form className="friends-add enter" style={{ "--i": 1 } as CSSProperties} onSubmit={add}>
        <input
          ref={input}
          className="input"
          value={name}
          maxLength={16}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("Add a friend by username", "Agregá un amigo por su nombre de usuario")}
          aria-label={t("Friend's username", "Nombre de usuario del amigo")}
          autoComplete="off"
          spellCheck={false}
        />
        <Button type="submit" variant="primary" disabled={busy || name.trim().length < 3}>{t("Send request", "Enviar solicitud")}</Button>
      </form>
      <p className="friends-note" role="status" data-tone={note?.tone}>{note?.text}</p>

      <section className="friends-group enter" style={{ "--i": 2 } as CSSProperties}>
        <h2>{t("Share my world", "Compartir mi mundo")}</h2>
        <p className="friend-sub friend-help">{t("Works in any Minecraft version. Open your world to LAN in the game (Esc > Open to LAN), type the port it shows, and invite your friends. While you host (a world or a server), friends can join from their list and see your Minecraft version and mods.", "Funciona en cualquier versión de Minecraft. Abrí tu mundo a LAN en el juego (Esc > Abrir a LAN), escribí el puerto que muestra e invitá a tus amigos. Mientras alojás (un mundo o un servidor), tus amigos pueden unirse desde su lista y ven tu versión de Minecraft y tus mods.")}</p>
        <form className="friends-add" onSubmit={share}>
          <input className="input" inputMode="numeric" value={port} maxLength={5} onChange={(e) => { setPort(e.target.value.replace(/\D/g, "")); setShareNote(null); }} placeholder={t("Port from the game", "Puerto que muestra el juego")} aria-label={t("LAN port", "Puerto LAN")} aria-invalid={portBad} aria-describedby="share-note" autoComplete="off" />
          <Button type="submit" variant="primary" disabled={sharing || port.length < 4}>{sharing ? t("Opening…", "Abriendo…") : t("Open tunnel", "Abrir túnel")}</Button>
        </form>
        <p id="share-note" className="friends-note friends-note-field" role="status" data-tone={shareNote?.tone ?? (portBad ? "err" : undefined)}>
          {shareNote?.text ?? (portBad ? t("Use the port the game shows, a number from 1024 to 65535.", "Usá el puerto que muestra el juego: un número de 1024 a 65535.") : detected && port === detected ? t(`Your open world was detected on port ${detected}. Just press Open tunnel.`, `Detectamos tu mundo abierto en el puerto ${detected}. Solo tocá Abrir túnel.`) : "")}
        </p>
        {relink && <TunnelRelink busy={sharing} onRelink={() => void share()} />}
        {address && (
          <div className="friends-add" role="group" aria-label={t("Your world's IP", "IP de tu mundo")}>
            <input className="input" readOnly value={address} onFocus={(e) => e.currentTarget.select()} aria-label={t("IP for your friends", "IP para tus amigos")} />
            <Button type="button" variant="primary" onClick={() => copy(address)}>{t("Copy IP", "Copiar IP")}</Button>
          </div>
        )}
      </section>

      {invites.length > 0 && (
        <section className="friends-group enter" style={{ "--i": 3 } as CSSProperties}>
          <h2>{t("Invitations", "Invitaciones")}</h2>
          <ul>
            {invites.map((i) => (
              <li className="friend-row" key={i.id}>
                <SkinHead name={i.from} size={38} skin={findSkin(friends, i.from)} />
                <span className="friend-main">
                  <span className="friend-name">{i.from}</span>
                  <span className="friend-sub">{t("invited you to", "te invitó a")} {i.world ?? t("their world", "su mundo")} · {i.address}</span>
                </span>
                <span className="friend-actions">
                  <Button variant="primary" onClick={() => copy(i.address)}>{t("Copy IP", "Copiar IP")}</Button>
                  <Button variant="ghost" onClick={() => ipc.gameInviteDismiss(i.id).then(() => setInvites((l) => l.filter((x) => x.id !== i.id)), () => undefined)}>{t("Dismiss", "Descartar")}</Button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="friends-cols">
        {incoming.length > 0 && (
          <section className="friends-group">
            <h2>{t("Requests for you", "Solicitudes para vos")}</h2>
            <ul>
              {incoming.map((r) => (
                <li className="friend-row" key={r.id}>
                  <SkinHead name={r.username} size={38} skin={r.skin} />
                  <span className="friend-main"><span className="friend-name">{r.username}</span><span className="friend-sub">{t("wants to be your friend", "quiere ser tu amigo")}</span></span>
                  <span className="friend-actions">
                    <Button variant="primary" disabled={busy} onClick={() => run(() => ipc.friendsRespond(r.id, true), t(`You and ${r.username} are now friends.`, `Ahora vos y ${r.username} son amigos.`))}>{t("Accept", "Aceptar")}</Button>
                    <Button variant="ghost" disabled={busy} onClick={() => run(() => ipc.friendsRespond(r.id, false), "")}>{t("Decline", "Rechazar")}</Button>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {online.length > 0 && (
          <section className="friends-group">
            <h2>{t("Online", "En línea")}</h2>
            <ul>{online.map((f) => <FriendRow key={f.username} f={f} onJoin={() => setJoining(f.username)} onChat={() => openChat(f.username)} unread={unread[f.username]} onRemove={() => run(() => ipc.friendsRemove(f.username), "")} onInvite={address ? () => run(() => ipc.gameInviteSend(f.username, address, null).then(() => t(`Invitation sent to ${f.username}.`, `Invitación enviada a ${f.username}.`))) : undefined} />)}</ul>
          </section>
        )}

        {offline.length > 0 && (
          <section className="friends-group">
            <h2>{t("Offline", "Desconectados")}</h2>
            <ul>{offline.map((f) => <FriendRow key={f.username} f={f} onChat={() => openChat(f.username)} unread={unread[f.username]} onRemove={() => run(() => ipc.friendsRemove(f.username), "")} />)}</ul>
          </section>
        )}

        {outgoing.length > 0 && (
          <section className="friends-group">
            <h2>{t("Waiting for an answer", "Esperando respuesta")}</h2>
            <ul>
              {outgoing.map((r) => (
                <li className="friend-row" key={r.id} data-off="true">
                  <SkinHead name={r.username} size={38} skin={r.skin} />
                  <span className="friend-main"><span className="friend-name">{r.username}</span><span className="friend-sub">{t("request sent", "solicitud enviada")}</span></span>
                  <Button variant="ghost" disabled={busy} onClick={() => run(() => ipc.friendsRemove(r.username), "")}>{t("Cancel", "Cancelar")}</Button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {empty && (
          <section className="mods-empty">
            <h2>{t("No friends yet", "Todavía no tenés amigos")}</h2>
            <p>{t("Type a friend's username above and send a request. They will see it the next time they open the launcher.", "Escribí arriba el nombre de usuario de un amigo y mandale una solicitud. La va a ver la próxima vez que abra el launcher.")}</p>
          </section>
        )}
      </div>

      <InviteLinks />
      <section className="friends-group">
        <h2>{t("Paste an invitation", "Pegá una invitación")}</h2>
        <PasteInvite />
      </section>
    {joining && <JoinDialog friend={joining} onClose={() => setJoining(null)} />}
    </div>
  );
}
