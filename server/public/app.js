// No framework, no innerHTML with user data: everything user-controlled goes through textContent.
const app = document.getElementById("app");
const toastEl = document.getElementById("toast");
const LAUNCHER_URL = "/download";
const REPO_URL = "https://github.com/PedroRouge/litoral-launcher";

let token = localStorage.getItem("token");
let me = null;
let status = null; // public: notice, registration, news
let skinInfo; // undefined = not loaded yet, null = no skin, object = { url, model }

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

async function api(method, path, { body, raw } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (raw) { payload = raw; headers["content-type"] = "image/png"; }
  else if (body !== undefined) { payload = JSON.stringify(body); headers["content-type"] = "application/json"; }
  let res;
  try { res = await fetch(path, { method, headers, body: payload }); }
  catch { throw new Error("No se pudo conectar. Revisá tu conexión."); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && token && path !== "/v1/login") { setToken(null); skinInfo = undefined; render(); }
    const e = data?.error ?? {};
    const failure = new Error(explain(e) || `No se pudo completar la acción (error ${res.status}).`);
    failure.code = e.code;
    throw failure;
  }
  return data;
}

/** Server answers the website says in Spanish. */
function explain(e) {
  if (e.code === "account_banned") return `Tu cuenta está bloqueada de forma permanente. Motivo: ${e.reason ?? "no se indicó"}.`;
  if (e.code === "account_suspended") return `Tu cuenta está suspendida hasta el ${new Date(e.until * 1000).toLocaleString("es", { dateStyle: "long", timeStyle: "short" })}. Motivo: ${e.reason ?? "no se indicó"}.`;
  if (e.code === "temp_password_expired") return "La contraseña temporal venció. Pedile una nueva a un administrador.";
  if (e.code === "password_change_required") return "Primero cambiá tu contraseña temporal.";
  if (e.code === "bad_setting") {
    if (/minVersion/.test(e.message)) return "La versión mínima se escribe así: 1.2.3.";
    if (/notice|level|hours/.test(e.message)) return "El aviso es texto simple de 1 a 200 caracteres y dura de 1 a 720 horas.";
    return "Ese valor está fuera del rango permitido.";
  }
  return ERRORS[e.code] ?? "";
}

/** The server answers in English; this is what people read, by error code. */
const ERRORS = {
  age_required: "Para crear la cuenta tenés que confirmar que sos mayor de 13 años.",
  bad_address: "Esa dirección de servidor no es válida.",
  bad_count: "Podés crear de 1 a 20 invitaciones por vez.",
  bad_days: "Los días están fuera del rango permitido.",
  bad_credentials: "Usuario o contraseña incorrectos.",
  bad_email: "Ese email no parece correcto.",
  bad_invite: "El código de invitación no es válido, ya se usó o venció.",
  bad_json: "El pedido llegó mal formado. Recargá la página y probá de nuevo.",
  bad_link: "El enlace tiene que empezar con https:// y tener hasta 300 caracteres.",
  bad_name: "Ese nombre no es válido.",
  bad_news: "El título y el texto son obligatorios, sin HTML y sin pasarse del largo.",
  bad_password: "La contraseña tiene que tener de 8 a 128 caracteres.",
  bad_reason: "Escribí un motivo de 1 a 200 caracteres: la persona lo va a leer.",
  bad_request: "El pedido no es válido.",
  bad_skin: "Ese archivo no es una skin válida.",
  bad_skin_size: "La skin tiene que ser de 64×64 o 64×32 píxeles.",
  bad_username: "El usuario lleva de 3 a 16 letras, números o guion bajo.",
  cf_unavailable: "El catálogo no está disponible ahora.",
  feature_disabled: "Un administrador apagó esta función por ahora.",
  files_unavailable: "El almacenamiento de archivos no está configurado.",
  forbidden: "Solo administradores.",
  identity_blocked: "Ese usuario o email no se puede usar.",
  is_owner: "No se puede sacar al dueño. Borrá la comunidad.",
  last_admin: "Sos el único administrador. Antes de borrar la cuenta, nombrá a otro.",
  not_blocked: "Esa cuenta no está sancionada.",
  not_found: "Eso ya no existe.",
  not_member: "Esa persona no está en la comunidad.",
  rate_limited: "Demasiados intentos. Esperá un momento y probá de nuevo.",
  self: "No podés hacer eso sobre tu propia cuenta.",
  setup_code: "El código de instalación es incorrecto o no está configurado.",
  storage_failed: "Falló el almacenamiento. Probá de nuevo.",
  storage_full: "El almacenamiento está lleno.",
  target_blocked: "Esa cuenta está sancionada.",
  target_is_admin: "Esa cuenta es o fue administradora: primero hay que quitarle el rol, y su contraseña no se puede restablecer.",
  too_large: "El contenido es demasiado grande.",
  unauthorized: "Tu sesión venció. Entrá de nuevo.",
  user_not_found: "No hay ningún usuario con ese nombre.",
  username_taken: "Ese usuario ya está en uso.",
  name_taken: "Ese nombre ya está en uso.",
  update_required: "Actualizá el launcher para continuar.",
};

function setToken(t) {
  token = t;
  if (t) localStorage.setItem("token", t); else localStorage.removeItem("token");
}

const fmtDate = (s) => (s ? new Date(s * 1000).toLocaleDateString("es") : "—");

/* ---------- avatar: head of the chosen skin, or a default face ---------- */
const FACE = ["HHHHHHHH", "HHHHHHHH", "HSSSSSSH", "SWBSSBWS", "SSSSSSSS", "SSSNNSSS", "SSMMMMSS", "SSMSSMSS"];
const FACE_COLORS = { H: "#4a3321", S: "#c08a62", W: "#f4f3ef", B: "#3d4fa8", N: "#9a6a47", M: "#6b4630" };

function drawHead(canvas, img) {
  const px = 8; // 8x8 head, one skin pixel = 8 canvas pixels
  canvas.width = canvas.height = 8 * px;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (img) {
    ctx.drawImage(img, 8, 8, 8, 8, 0, 0, 8 * px, 8 * px);   // face
    ctx.drawImage(img, 40, 8, 8, 8, 0, 0, 8 * px, 8 * px);  // hat layer
    return;
  }
  FACE.forEach((row, y) => [...row].forEach((c, x) => { ctx.fillStyle = FACE_COLORS[c]; ctx.fillRect(x * px, y * px, px, px); }));
}

function avatar(size = "md") {
  const canvas = h("canvas", { class: "avatar-px", width: 64, height: 64, "aria-hidden": "true" });
  const box = h("span", { class: `avatar avatar-${size}` }, canvas);
  const paint = async () => {
    if (skinInfo === undefined) await loadSkinInfo();
    try { drawHead(canvas, skinInfo ? await loadImage(skinInfo.url) : null); } catch { drawHead(canvas, null); }
  };
  drawHead(canvas, null);
  paint();
  return box;
}

async function loadSkinInfo() {
  try { skinInfo = (await api("GET", "/v1/skin")).skin; } catch { skinInfo = null; }
}

/* ---------- header ---------- */
function drawHeader(route) {
  const nav = document.getElementById("mainnav");
  const end = document.getElementById("topend");
  const link = (href, label, on) => h("a", { href, class: "navlink", "aria-current": on ? "page" : false }, label);
  nav.replaceChildren(
    link("#/", "Inicio", route.page === "home"),
    link("#/cuenta", "Mi cuenta", route.page === "account"));
  if (!me) {
    end.replaceChildren(
      h("a", { class: "btn btn-ghost btn-sm", href: "#/entrar" }, "Entrar"),
      h("a", { class: "btn btn-lime btn-sm", href: LAUNCHER_URL, rel: "noopener" }, "Descargar"));
    return;
  }
  const menu = h("div", { class: "menu", role: "menu", hidden: true },
    h("div", { class: "menu-who" }, h("b", {}, me.username), h("small", {}, me.isAdmin ? "Administrador" : "Cuenta Litoral")),
    h("a", { href: "#/cuenta/perfil", role: "menuitem" }, "Perfil"),
    h("a", { href: "#/cuenta/skin", role: "menuitem" }, "Skin"),
    h("a", { href: "#/cuenta/seguridad", role: "menuitem" }, "Seguridad"),
    me.isAdmin ? h("a", { href: "#/cuenta/admin", role: "menuitem" }, "Administración") : null,
    h("button", { type: "button", role: "menuitem", onclick: signOut }, "Salir"));
  const btn = h("button", { type: "button", class: "avatar-btn", "aria-haspopup": "menu", "aria-expanded": "false", "aria-label": `Cuenta de ${me.username}` }, avatar("sm"));
  const close = () => { menu.hidden = true; btn.setAttribute("aria-expanded", "false"); };
  btn.addEventListener("click", (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; btn.setAttribute("aria-expanded", String(!menu.hidden)); });
  menu.addEventListener("click", (e) => { if (e.target.closest("a")) close(); });
  document.addEventListener("click", (e) => { if (!menu.hidden && !menu.contains(e.target)) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !menu.hidden) { close(); btn.focus(); } });
  end.replaceChildren(h("a", { class: "btn btn-lime btn-sm", href: LAUNCHER_URL, rel: "noopener" }, "Descargar"), h("div", { class: "menu-wrap" }, btn, menu));
}

async function signOut() {
  try { await api("POST", "/v1/logout"); } catch { /* already gone */ }
  setToken(null); skinInfo = undefined; me = null;
  location.hash = "#/";
  render();
}

/* ---------- home ---------- */
const FEATURES = [
  ["Cuenta y skin propias", "Elegí tu usuario y subí tu skin: se ve en el juego, con tus amigos."],
  ["Amigos y mundos compartidos", "Mirá quién está jugando e invitá a tu mundo. Compartilo con un túnel, sin tocar el router."],
  ["Mods, packs y shaders", "Buscá en CurseForge y Modrinth, instalá modpacks, resource packs y shaders, y actualizá mods con copia de seguridad."],
  ["Servidores en tu PC", "Creá un servidor, encendelo y pasale la IP a tus amigos. Sin alquilar nada."],
  ["Exportá e importá", "Guardá una instancia en un solo archivo, verificado, para llevarla a otra PC o compartirla."],
  ["Código abierto", "Licencia MIT. Es un proyecto independiente, sin relación con Mojang ni Microsoft."],
];

function homeView() {
  const line = (t) => h("span", { class: "ln" }, h("span", {}, t));
  const secondary = me
    ? h("a", { class: "btn btn-ghost", href: "#/cuenta" }, "Ir a mi cuenta")
    : h("a", { class: "btn btn-ghost", href: "#/entrar/registro" }, "Crear cuenta");
  return [
    h("section", { class: "hero" },
      h("h1", { class: "display hero-title", "aria-label": "Jugá con tu cuenta Litoral" }, line("Jugá con"), line("tu cuenta"), line("Litoral")),
      h("p", { class: "lede" }, "Un launcher de Minecraft con cuentas y skins propias, amigos, mods y servidores. Hecho en Paraná."),
      h("div", { class: "row cta" }, h("a", { class: "btn btn-lime", href: LAUNCHER_URL, rel: "noopener" }, "Descargar el launcher"), secondary)),
    h("section", { class: "dl-band", "aria-label": "Descarga" },
      h("div", {}, h("h2", {}, "Descargá para Windows"),
        h("p", { class: "muted" }, "Windows 10 u 11 · Gratis · Se actualiza solo")),
      h("a", { class: "btn btn-lime", href: LAUNCHER_URL, rel: "noopener" }, "Descargar"),
      h("p", { class: "dl-note muted" }, "Si Windows muestra un aviso de SmartScreen, elegí “Más información” y luego “Ejecutar de todas formas”: el instalador todavía no está firmado.")),
    h("section", { "aria-labelledby": "feat" },
      h("h2", { class: "sec-title", id: "feat" }, "Qué trae"),
      h("div", { class: "feat-grid" }, FEATURES.map(([t, d]) => h("article", { class: "feat" }, h("h3", {}, t), h("p", {}, d))))),
    h("section", { "aria-labelledby": "steps" },
      h("h2", { class: "sec-title", id: "steps" }, "Cómo empezar"),
      h("ol", { class: "steps" },
        h("li", {}, h("b", {}, "1"), h("span", {}, "Creá tu cuenta", h("small", {}, "Solo necesitás un usuario y una contraseña."))),
        h("li", {}, h("b", {}, "2"), h("span", {}, "Descargá el launcher", h("small", {}, "Para Windows. Se actualiza solo."))),
        h("li", {}, h("b", {}, "3"), h("span", {}, "Entrá con tu usuario", h("small", {}, "Abajo a la izquierda, en el menú de cuenta del launcher."))))),
    h("p", { class: "muted src" }, "Código y versiones en ", h("a", { href: REPO_URL, rel: "noopener" }, "GitHub"), "."),
  ];
}

/* ---------- sign in / sign up ---------- */
function authView(initial) {
  let mode = initial;
  const box = h("section", { class: "card" });
  const draw = () => {
    const err = h("p", { class: "err", role: "alert" });
    const user = h("input", { type: "text", name: "username", autocomplete: "username", required: true, maxlength: 16 });
    const pass = h("input", { type: "password", name: "password", autocomplete: mode === "login" ? "current-password" : "new-password", required: true, minlength: mode === "login" ? 1 : 8, maxlength: 128 });
    const invite = h("input", { type: "text", name: "invite", autocomplete: "off", placeholder: "Si no tenés uno, dejalo vacío" });
    const email = h("input", { type: "email", name: "email", autocomplete: "email", placeholder: "opcional" });
    const over13 = h("input", { type: "checkbox", name: "over13", required: true });
    const submit = h("button", { class: "btn btn-lime", type: "submit" }, mode === "login" ? "Entrar" : "Crear cuenta");
    const extra = h("div", {});
    const form = h("form", {
      onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = ""; extra.replaceChildren(); submit.disabled = true;
        try {
          const body = { username: user.value, password: pass.value };
          if (mode === "register") { body.over13 = over13.checked; body.invite = invite.value; if (email.value) body.email = email.value; }
          const r = await api("POST", mode === "login" ? "/v1/login" : "/v1/register", { body });
          setToken(r.token); skinInfo = undefined; location.hash = "#/cuenta"; await render();
        } catch (ex) {
          err.textContent = ex.message; submit.disabled = false;
          if (ex.code === "account_banned" || ex.code === "account_suspended") extra.replaceChildren(eraseForm(user.value, pass.value));
        }
      },
    },
      h("label", {}, "Usuario", user),
      h("label", {}, "Contraseña", pass),
      mode === "register" ? [h("label", {}, status?.registrationOpen === false ? "Código de invitación (el registro está cerrado)" : "Código de invitación (opcional)", invite), h("label", {}, "Email (opcional, solo para que te encuentren)", email), h("label", { class: "agree" }, over13, "Soy mayor de 13 años")] : null,
      err, submit, extra,
      mode === "register" ? h("p", { class: "muted small" }, "Al crear la cuenta aceptás las ", h("a", { href: "/terms" }, "reglas de uso"), " y la ", h("a", { href: "/privacy" }, "política de privacidad"), ".") : null);
    const tab = (m, label) => h("button", { type: "button", role: "tab", class: "t-tab", "aria-selected": String(mode === m), onclick: () => { mode = m; draw(); } }, label);
    box.replaceChildren(h("div", { class: "t-tabs", role: "tablist" }, tab("login", "Entrar"), tab("register", "Crear cuenta")), form);
    user.focus();
  };
  draw();
  return [h("div", { class: "narrow" },
    h("h1", { class: "display page-title" }, "Tu cuenta"),
    h("p", { class: "lede" }, "Entrá o creá tu usuario. Es la misma cuenta que usás en el launcher."),
    box)];
}

/* ---------- skin preview ---------- */
function drawSkin(canvas, img, slim) {
  const px = 8; // one skin pixel = 8 canvas pixels; CSS scales the canvas down again
  canvas.width = 16 * px; canvas.height = 32 * px;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const legacy = img.height === 32;
  const part = (sx, sy, w, hgt, dx, dy, flip = false) => {
    ctx.save();
    if (flip) { ctx.translate((dx + w) * px, dy * px); ctx.scale(-1, 1); ctx.drawImage(img, sx, sy, w, hgt, 0, 0, w * px, hgt * px); }
    else ctx.drawImage(img, sx, sy, w, hgt, dx * px, dy * px, w * px, hgt * px);
    ctx.restore();
  };
  const aw = slim ? 3 : 4;
  const armX = 4 - aw + 0; // left edge of the figure's right arm
  part(8, 8, 8, 8, 4, 0);                       // head
  part(20, 20, 8, 12, 4, 8);                    // body
  part(44, 20, aw, 12, armX, 8);                // right arm
  part(legacy ? 44 : 36, legacy ? 20 : 52, aw, 12, 12, 8, legacy); // left arm
  part(4, 20, 4, 12, 4, 20);                    // right leg
  part(legacy ? 4 : 20, legacy ? 20 : 52, 4, 12, 8, 20, legacy);   // left leg
  part(40, 8, 8, 8, 4, 0);                      // hat layer
  if (!legacy) { part(20, 36, 8, 12, 4, 8); }   // jacket layer
}

function loadImage(src) {
  return new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error("No se pudo leer la imagen.")); i.src = src; });
}

/* ---------- account ---------- */
async function skinCard() {
  const card = h("section", { class: "card" });
  const canvas = h("canvas", { width: 128, height: 256, "aria-label": "Vista previa de tu skin" });
  let pending = null; // File chosen but not uploaded yet
  let model = "classic";

  const fileInput = h("input", { type: "file", accept: "image/png", hidden: true });
  const status = h("p", { class: "muted" }, "Sin skin: se usa la de Steve.");
  const err = h("p", { class: "err", role: "alert" });
  const upload = h("button", { class: "btn btn-lime", disabled: true, onclick: async () => {
    err.textContent = ""; upload.disabled = true;
    try {
      const r = await api("PUT", `/v1/skin?model=${model}`, { raw: new Uint8Array(await pending.arrayBuffer()) });
      pending = null; toast("Skin guardada"); status.textContent = "Skin guardada."; model = r.model;
      skinInfo = undefined; await render();
    } catch (ex) { err.textContent = ex.message; upload.disabled = false; }
  } }, "Guardar skin");
  const remove = h("button", { class: "btn btn-danger", onclick: async () => {
    try { await api("DELETE", "/v1/skin"); toast("Skin quitada"); skinInfo = undefined; await render(); } catch (ex) { err.textContent = ex.message; }
  } }, "Quitar");

  const preview = async (src, slim) => { try { drawSkin(canvas, await loadImage(src), slim); } catch (ex) { err.textContent = ex.message; } };
  const choose = async (file) => {
    err.textContent = "";
    if (!file) return;
    if (file.type !== "image/png") { err.textContent = "Tiene que ser un PNG."; return; }
    if (file.size > 16 * 1024) { err.textContent = "El archivo pesa más de 16 KB."; return; }
    pending = file; upload.disabled = false; status.textContent = `Listo para guardar: ${file.name}`;
    await preview(URL.createObjectURL(file), model === "slim");
  };

  const drop = h("div", { class: "drop", tabindex: "0", role: "button",
    onclick: () => fileInput.click(),
    onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); } },
    ondragover: (e) => { e.preventDefault(); drop.classList.add("over"); },
    ondragleave: () => drop.classList.remove("over"),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove("over"); choose(e.dataTransfer.files[0]); },
  }, "Arrastrá un PNG de 64×64 o hacé clic para elegirlo");
  fileInput.addEventListener("change", () => choose(fileInput.files[0]));

  const radio = (value, label) => h("label", {}, h("input", { type: "radio", name: "model", value, checked: value === model, onchange: () => { model = value; if (pending) preview(URL.createObjectURL(pending), value === "slim"); } }), label);

  const { skin } = await api("GET", "/v1/skin");
  if (skin) { model = skin.model; status.textContent = "Tu skin actual."; await preview(skin.url, skin.model === "slim"); }

  const radios = h("div", { class: "radio", role: "radiogroup", "aria-label": "Modelo de brazos" }, radio("classic", "Clásico (brazos de 4 px)"), radio("slim", "Slim (brazos de 3 px)"));
  card.append(h("h2", {}, "Skin"), h("div", { class: "skin" }, h("div", { class: "stage" }, canvas),
    h("div", {}, status, drop, fileInput, h("div", { class: "row" }, radios), h("div", { class: "row" }, upload, skin ? remove : null), err)));
  return card;
}

function profilePanel() {
  const err = h("p", { class: "err", role: "alert" });
  const email = h("input", { type: "email", value: me.email ?? "", placeholder: "sin email", autocomplete: "email" });
  const who = h("section", { class: "card who" }, avatar("lg"),
    h("div", {}, h("h2", { class: "who-name" }, me.username), h("p", { class: "muted" }, me.isAdmin ? "Administrador" : "Cuenta Litoral"),
      h("a", { class: "linkish", href: "#/cuenta/skin" }, "Cambiar skin")));
  const data = h("section", { class: "card" }, h("h2", {}, "Datos"),
    h("form", { onsubmit: async (e) => { e.preventDefault(); err.textContent = ""; try { await api("PATCH", "/v1/me", { body: { email: email.value || null } }); me.email = email.value || null; toast("Email guardado"); } catch (ex) { err.textContent = ex.message; } } },
      h("label", {}, "Usuario", h("input", { type: "text", value: me.username, readonly: true, "aria-readonly": "true" })),
      h("label", {}, "Email (opcional, solo para que te encuentren)", email), err,
      h("div", { class: "row" }, h("button", { type: "submit" }, "Guardar email"))));
  const dl = h("section", { class: "card c-dl" }, h("h2", {}, "El launcher"),
    h("p", { class: "muted dl-copy" }, `Descargalo, abrí el menú de cuenta (abajo a la izquierda) y entrá como ${me.username}.`),
    h("a", { class: "btn btn-lime", href: LAUNCHER_URL, rel: "noopener" }, "Descargar para Windows"));
  return h("div", { class: "stack" }, who, data, dl);
}

function securityPanel() {
  const err = h("p", { class: "err", role: "alert" });
  const cur = h("input", { type: "password", autocomplete: "current-password", required: true });
  const next = h("input", { type: "password", autocomplete: "new-password", required: true, minlength: 8, maxlength: 128 });
  const pw = h("section", { class: "card" }, h("h2", {}, "Contraseña"),
    h("form", { onsubmit: async (e) => { e.preventDefault(); err.textContent = ""; try { const r = await api("POST", "/v1/me/password", { body: { password: cur.value, newPassword: next.value } }); setToken(r.token); cur.value = next.value = ""; toast("Contraseña cambiada"); } catch (ex) { err.textContent = ex.message; } } },
      h("label", {}, "Contraseña actual", cur), h("label", {}, "Contraseña nueva (8+ caracteres)", next), err,
      h("p", { class: "muted small" }, "Al cambiarla se cierra la sesión en tus otros dispositivos."),
      h("div", { class: "row" }, h("button", { type: "submit" }, "Cambiar contraseña"))));

  const derr = h("p", { class: "err", role: "alert" });
  const dpass = h("input", { type: "password", autocomplete: "current-password", required: true });
  const danger = h("section", { class: "card danger" }, h("h2", {}, "Borrar la cuenta"),
    h("p", { class: "muted" }, "Se borran tu usuario, tu skin y tus amistades. No se puede deshacer."),
    h("form", { onsubmit: async (e) => {
      e.preventDefault(); derr.textContent = "";
      if (!confirm("¿Borrar tu cuenta para siempre?")) return;
      try { await api("DELETE", "/v1/me", { body: { password: dpass.value } }); setToken(null); skinInfo = undefined; me = null; location.hash = "#/"; toast("Cuenta borrada"); await render(); }
      catch (ex) { derr.textContent = ex.message; }
    } }, h("label", {}, "Tu contraseña", dpass), derr, h("div", { class: "row" }, h("button", { type: "submit", class: "btn-danger" }, "Borrar mi cuenta"))));
  const out = h("section", { class: "card" }, h("h2", {}, "Sesión"),
    h("p", { class: "muted" }, "Cerrá la sesión de esta web. El launcher tiene su propia sesión."),
    h("div", { class: "row" }, h("button", { type: "button", onclick: signOut }, "Salir")));
  return h("div", { class: "stack" }, pw, out, danger);
}

/* ---------- notices, temporary password ---------- */
const longDate = (s) => new Date(s * 1000).toLocaleDateString("es", { day: "numeric", month: "long", year: "numeric" });

/** The administrators' notice, and the permanent one after an admin reset this account's password. */
function drawBands() {
  const bands = [];
  if (me?.passwordResetAt) bands.push(h("div", { class: "band", "data-level": "warning", role: "status" }, h("p", {}, `Un administrador restableció tu contraseña el ${longDate(me.passwordResetAt)}.`)));
  const n = status?.notice;
  if (n && String(n.id) !== localStorage.getItem("noticeDismissed") && (n.expiresAt === null || n.expiresAt * 1000 > Date.now())) {
    const band = h("div", { class: "band", "data-level": n.level, role: n.level === "warning" ? "alert" : "status" }, h("p", {}, n.text),
      h("button", { type: "button", onclick: () => { localStorage.setItem("noticeDismissed", String(n.id)); band.remove(); } }, "Descartar"));
    bands.push(band);
  }
  document.getElementById("bands").replaceChildren(...bands);
}

/** With a temporary password this is the only thing the account can do. */
function mustChangeView() {
  const err = h("p", { class: "err", role: "alert" });
  const cur = h("input", { type: "password", autocomplete: "current-password", required: true });
  const next = h("input", { type: "password", autocomplete: "new-password", required: true, minlength: 8, maxlength: 128 });
  return [h("div", { class: "narrow" },
    h("h1", { class: "display page-title" }, "Elegí tu contraseña"),
    h("p", { class: "lede" }, "Entraste con una contraseña temporal. Vence a las 24 horas y solo sirve para elegir una nueva."),
    h("section", { class: "card" }, h("form", { onsubmit: async (e) => {
      e.preventDefault(); err.textContent = ""; e.submitter.disabled = true;
      try { const r = await api("POST", "/v1/me/password", { body: { password: cur.value, newPassword: next.value } }); setToken(r.token); me = null; toast("Contraseña cambiada"); await render(); }
      catch (ex) { err.textContent = ex.message; e.submitter.disabled = false; }
    } }, h("label", {}, "Contraseña temporal", cur), h("label", {}, "Contraseña nueva (8+ caracteres)", next), err,
      h("div", { class: "row" }, h("button", { type: "submit", class: "btn btn-lime" }, "Cambiar contraseña"), h("button", { type: "button", onclick: signOut }, "Salir")))))];
}

/** Someone sanctioned cannot sign in, but can still erase their account. */
function eraseForm(username, password) {
  const err = h("p", { class: "err", role: "alert" });
  return h("div", { class: "stack" }, h("p", { class: "muted small" }, "Podés pedir una revisión en GitHub, o borrar tu cuenta y tus datos."), err,
    h("div", { class: "row" }, h("a", { class: "linkish", href: `${REPO_URL}/issues`, rel: "noopener" }, "Pedir revisión"),
      h("button", { type: "button", class: "btn-danger", onclick: async () => {
        if (!confirm("¿Borrar tu cuenta para siempre?")) return;
        try { await api("POST", "/v1/account/delete", { body: { username, password } }); toast("Cuenta borrada"); location.hash = "#/"; }
        catch (ex) { err.textContent = ex.message; }
      } }, "Borrar mi cuenta")));
}

/* ---------- shell ---------- */
function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "entrar") return { page: "auth", mode: parts[1] === "registro" ? "register" : "login" };
  if (parts[0] === "cuenta") return { page: "account", tab: ["perfil", "skin", "seguridad", "admin"].includes(parts[1]) ? parts[1] : "perfil", section: parts[2] };
  return { page: "home" };
}

let renderId = 0;
async function render() {
  const id = ++renderId;
  const route = parseRoute();
  if (token && !me) {
    try { me = (await api("GET", "/v1/me")).user; } catch { me = null; }
  }
  if (id !== renderId) return;
  if (!token) me = null;

  if (me?.mustChangePassword) {
    document.getElementById("mainnav").replaceChildren();
    document.getElementById("topend").replaceChildren();
    drawBands();
    app.replaceChildren(...mustChangeView());
    return;
  }
  if (route.page === "account" && !me) { location.hash = "#/entrar"; return; }
  if (route.page === "auth" && me) { location.hash = "#/cuenta"; return; }
  if (route.page === "account" && route.tab === "admin" && !me.isAdmin) { location.hash = "#/cuenta/perfil"; return; }

  drawHeader(route);
  drawBands();
  let title = "Litoral Launcher | Tu cuenta para jugar Minecraft con amigos";
  let content;
  if (route.page === "home") content = homeView();
  else if (route.page === "auth") { content = authView(route.mode); title = "Entrar | Litoral Launcher"; }
  else {
    const tabs = [["perfil", "Perfil"], ["skin", "Skin"], ["seguridad", "Seguridad"], me.isAdmin ? ["admin", "Administración"] : null].filter(Boolean);
    const label = Object.fromEntries(tabs)[route.tab];
    title = `${label} | Mi cuenta | Litoral Launcher`;
    const panel = route.tab === "perfil" ? profilePanel() : route.tab === "skin" ? await skinCard() : route.tab === "seguridad" ? securityPanel() : await adminSection(route.section);
    if (id !== renderId) return;
    content = [
      h("div", { class: "acct-head" }, avatar("md"), h("h1", { class: "display page-title" }, "Hola, ", h("span", {}, me.username))),
      h("div", { class: "acct" },
        h("nav", { class: "acct-nav", "aria-label": "Mi cuenta" }, tabs.map(([k, l]) => h("a", { href: `#/cuenta/${k}`, "aria-current": k === route.tab ? "page" : false }, l))),
        h("div", { class: "acct-body" }, panel)),
    ];
  }
  document.title = title;
  app.replaceChildren(...content);
}

async function adminSection(section) {
  const { adminPanel, SECTIONS } = await import("./admin.js");
  return adminPanel({ h, api, toast, me }, SECTIONS.some(([k]) => k === section) ? section : "usuarios");
}

api("GET", "/v1/status").then((s) => { status = s; drawBands(); }, () => {});
window.addEventListener("hashchange", () => { render().then(() => { window.scrollTo(0, 0); app.focus({ preventScroll: true }); }); });
render();
