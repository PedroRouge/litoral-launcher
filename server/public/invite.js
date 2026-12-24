// The invitation page (/i/<code>). Shares the website session (localStorage "token"). Text from people goes through textContent.
const app = document.getElementById("app");
const toastEl = document.getElementById("toast");
const code = (location.pathname.split("/")[2] ?? "").toUpperCase();
const RELEASES = "https://github.com/PedroRouge/litoral-launcher/releases/latest";

let token = localStorage.getItem("token");

const h = (tag, props = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid);
  return el;
};

let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2600);
}

const ERRORS = {
  age_required: "Para crear la cuenta tenés que confirmar que sos mayor de 13 años.",
  account_banned: "Esa cuenta está bloqueada. Entrá desde Mi cuenta para ver el motivo.",
  account_suspended: "Esa cuenta está suspendida. Entrá desde Mi cuenta para ver el motivo.",
  bad_credentials: "Usuario o contraseña incorrectos.",
  bad_email: "Ese email no parece correcto.",
  bad_invite: "El código de registro no es válido, ya se usó o venció.",
  bad_password: "La contraseña tiene que tener de 8 a 128 caracteres.",
  bad_username: "El usuario lleva de 3 a 16 letras, números o guion bajo.",
  friend_limit: "Tu lista de amigos está llena.",
  identity_blocked: "Ese usuario o email no se puede usar.",
  inviter_friend_limit: "La lista de amigos de quien te invitó está llena.",
  password_change_required: "Primero cambiá tu contraseña temporal desde Mi cuenta.",
  rate_limited: "Demasiados intentos. Esperá un momento y probá de nuevo.",
  setup_code: "El registro todavía no está habilitado.",
  temp_password_expired: "La contraseña temporal venció. Pedile una nueva a un administrador.",
  username_taken: "Ese usuario ya está en uso.",
};

async function api(method, path, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  let res;
  try { res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); }
  catch { throw Object.assign(new Error("No se pudo conectar. Revisá tu conexión."), { code: "network" }); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const c = data?.error?.code;
    throw Object.assign(new Error(ERRORS[c] ?? `No se pudo completar la acción (error ${res.status}).`), { code: c, status: res.status });
  }
  return data;
}

function setToken(t) {
  token = t;
  if (t) localStorage.setItem("token", t); else localStorage.removeItem("token");
}

/* ---------- pieces ---------- */
function head(skinUrl) {
  const canvas = h("canvas", { class: "avatar-px", width: 64, height: 64, "aria-hidden": "true" });
  const ctx = canvas.getContext("2d");
  const face = ["HHHHHHHH", "HHHHHHHH", "HSSSSSSH", "SWBSSBWS", "SSSSSSSS", "SSSNNSSS", "SSMMMMSS", "SSMSSMSS"];
  const colors = { H: "#4a3321", S: "#c08a62", W: "#f4f3ef", B: "#3d4fa8", N: "#9a6a47", M: "#6b4630" };
  face.forEach((row, y) => [...row].forEach((c, x) => { ctx.fillStyle = colors[c]; ctx.fillRect(x * 8, y * 8, 8, 8); }));
  if (skinUrl) {
    const img = new Image();
    img.onload = () => {
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, 64, 64);
      ctx.drawImage(img, 8, 8, 8, 8, 0, 0, 64, 64);
      ctx.drawImage(img, 40, 8, 8, 8, 0, 0, 64, 64);
    };
    img.src = skinUrl;
  }
  return h("span", { class: "avatar inv-face" }, canvas);
}

/** The code, the two buttons and the copy helper: what someone needs at hand while installing. */
function pass(info) {
  const self = info.relation === "self";
  const copy = async () => {
    try { await navigator.clipboard.writeText(code); toast("Código copiado"); }
    catch { toast("No se pudo copiar. Seleccioná el código y copialo."); }
  };
  return h("aside", { class: "pass", "aria-label": "Tu invitación" },
    self ? null : h("a", { class: "btn btn-lime", href: `litoral://invite/${code}` }, "Abrir en Litoral Launcher"),
    self ? null : h("a", { class: "btn", href: "/download", rel: "noopener" }, "Descargar para Windows"),
    self ? null : h("p", { class: "muted small" }, "¿Usás Linux? Mirá ", h("a", { href: RELEASES, rel: "noopener" }, "todas las descargas"), "."),
    h("div", { class: "pass-stub" },
      h("p", { class: "muted small" }, "Código de la invitación"),
      h("p", { class: "pass-code" }, code),
      h("button", { type: "button", class: "btn btn-ghost btn-sm", onclick: copy }, "Copiar código"),
      h("p", { class: "muted small" }, `Sirve una sola vez. Vence el ${new Date(info.expiresAt * 1000).toLocaleDateString("es", { day: "numeric", month: "long" })}.`)));
}

/** Sign in or sign up without leaving the invitation. Accounts are only created on the website. */
function account(info, status) {
  const box = h("section", { class: "card inv-account", "aria-label": "Tu cuenta" });
  let mode = "register";
  const draw = (focus) => {
    const err = h("p", { class: "err", role: "alert" });
    const user = h("input", { type: "text", name: "username", autocomplete: "username", autocapitalize: "none", spellcheck: "false", required: true, maxlength: 16 });
    const pass_ = h("input", { type: "password", name: "password", autocomplete: mode === "login" ? "current-password" : "new-password", required: true, minlength: mode === "login" ? 1 : 8, maxlength: 128 });
    const closed = mode === "register" && status?.registrationOpen === false;
    const site = closed ? h("input", { type: "text", name: "invite", autocomplete: "off", required: true }) : null;
    const over13 = h("input", { type: "checkbox", name: "over13", required: true });
    const submit = h("button", { class: "btn btn-lime", type: "submit" }, mode === "login" ? "Entrar" : "Crear cuenta");
    const tab = (m, label) => h("button", { type: "button", role: "tab", class: "t-tab", "aria-selected": String(mode === m), onclick: () => { mode = m; draw(true); } }, label);
    box.replaceChildren(
      h("div", { class: "t-tabs", role: "tablist" }, tab("register", "Crear cuenta"), tab("login", "Ya tengo cuenta")),
      h("form", {
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = ""; submit.disabled = true;
          try {
            const body = { username: user.value, password: pass_.value };
            if (mode === "register") { body.over13 = over13.checked; if (site) body.invite = site.value; }
            const r = await api("POST", mode === "login" ? "/v1/login" : "/v1/register", body);
            setToken(r.token);
            await show();
          } catch (ex) { err.textContent = ex.message; submit.disabled = false; }
        },
      },
        h("label", {}, "Usuario", user),
        h("label", {}, mode === "login" ? "Contraseña" : "Contraseña (8 o más caracteres)", pass_),
        site ? h("label", {}, "Código de registro (el registro está cerrado, pedíselo al administrador)", site) : null,
        mode === "register" ? h("label", { class: "agree" }, over13, "Soy mayor de 13 años") : null,
        err, submit,
        mode === "register" ? h("p", { class: "muted small" }, "Al crear la cuenta aceptás las ", h("a", { href: "/terms" }, "reglas de uso"), " y la ", h("a", { href: "/privacy" }, "política de privacidad"), ".") : null));
    if (focus) user.focus();
  };
  draw(false);
  return box;
}

function steps(info) {
  const name = info.inviter.username;
  const step = (n, title, detail) => h("li", {}, h("b", {}, n), h("span", {}, title, h("small", {}, detail)));
  return h("ol", { class: "steps" },
    step("1", info.relation === "anonymous" ? "Creá tu cuenta acá abajo" : "Tu cuenta está lista", "Es gratis y es la misma que usás en el launcher."),
    step("2", "Descargá e instalá el launcher", "Entrá con ese usuario desde el menú de cuenta, abajo a la izquierda."),
    step("3", "Volvé y tocá “Abrir en Litoral Launcher”", `Si no se abre, pegá el código en la sección de amigos del launcher. Quedás como amigo de ${name}.`));
}

function accept(info) {
  const err = h("p", { class: "err", role: "alert" });
  const button = h("button", { type: "button", class: "btn", onclick: async () => {
    button.disabled = true; err.textContent = "";
    try { await api("POST", "/v1/friend-invites/redeem", { code }); toast(`Ya son amigos con ${info.inviter.username}`); await show(); }
    catch (ex) { err.textContent = ex.message; button.disabled = false; }
  } }, "Aceptar la invitación acá");
  return h("div", { class: "inv-accept" }, h("p", { class: "muted" }, "Si ya tenés el launcher, abrilo con el botón. También podés aceptar desde la web."), button, err);
}

/* ---------- states ---------- */
function message(title, text, ...actions) {
  app.replaceChildren(h("div", { class: "narrow" },
    h("h1", { class: "display page-title" }, title),
    h("p", { class: "lede" }, text),
    h("div", { class: "row cta" }, actions)));
}

async function show() {
  let info;
  try {
    try { info = await api("POST", "/v1/friend-invites/lookup", { code }); }
    catch (ex) {
      // An old or blocked web session must not hide the invitation.
      if (!token || (ex.status !== 401 && ex.status !== 403)) throw ex;
      if (ex.status === 401) setToken(null); else token = null;
      info = await api("POST", "/v1/friend-invites/lookup", { code });
    }
  } catch (ex) {
    if (ex.code === "invite_invalid") {
      message("Esta invitación ya no sirve", "Venció, se anuló o alguien ya la usó. Pedile a tu amigo que genere un link nuevo desde el launcher.",
        h("a", { class: "btn btn-lime", href: "/" }, "Conocer Litoral Launcher"));
    } else {
      message("No se pudo abrir", ex.message, h("button", { type: "button", class: "btn btn-lime", onclick: show }, "Probar de nuevo"));
    }
    return;
  }
  const name = info.inviter.username;
  const status = info.relation === "anonymous" ? await api("GET", "/v1/status").catch(() => null) : null;
  const self = info.relation === "self";
  const friends = info.relation === "friends";
  const title = self ? "Este es tu link" : friends ? `Ya sos amigo de ${name}` : `${name} te invita a jugar`;
  document.title = `${title} | Litoral Launcher`;

  const intro = self
    ? (info.used ? "Ya lo usaron. Para invitar a alguien más, generá otro desde el launcher." : "Mandáselo a un amigo. Funciona una sola vez.")
    : friends ? "Abrí el launcher para ver a qué está jugando y sumarte."
    : "Aceptá la invitación y quedan como amigos en Litoral Launcher, para jugar Minecraft juntos.";

  app.replaceChildren(...[
    h("div", { class: "inv-head" }, head(info.inviter.skinUrl),
      h("h1", { class: "display inv-title" }, title)),
    h("p", { class: "lede" }, intro),
    info.hosting && !self ? h("p", { class: "inv-live" }, `${name} tiene un mundo abierto ahora.`) : null,
    h("div", { class: "inv-grid" },
      pass(info),
      h("div", {},
        self || friends ? null : steps(info),
        info.relation === "anonymous" ? account(info, status) : null,
        info.relation === "none" ? accept(info) : null)),
  ].filter(Boolean));
}

show();
