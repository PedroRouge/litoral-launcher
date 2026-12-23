// No framework, no innerHTML with user data: everything user-controlled goes through textContent.
const app = document.getElementById("app");
const toastEl = document.getElementById("toast");
const LAUNCHER_URL = "/download";
const REPO_URL = "https://github.com/PedroRouge/litoral-launcher";

let token = localStorage.getItem("token");
let me = null;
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
    throw new Error(data?.error?.message || `Error ${res.status}`);
  }
  return data;
}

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
    const submit = h("button", { class: "btn btn-lime", type: "submit" }, mode === "login" ? "Entrar" : "Crear cuenta");
    const form = h("form", {
      onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = ""; submit.disabled = true;
        try {
          const body = { username: user.value, password: pass.value };
          if (mode === "register") { body.invite = invite.value; if (email.value) body.email = email.value; }
          const r = await api("POST", mode === "login" ? "/v1/login" : "/v1/register", { body });
          setToken(r.token); skinInfo = undefined; location.hash = "#/cuenta"; await render();
        } catch (ex) { err.textContent = ex.message; submit.disabled = false; }
      },
    },
      h("label", {}, "Usuario", user),
      h("label", {}, "Contraseña", pass),
      mode === "register" ? [h("label", {}, "Código de invitación (opcional)", invite), h("label", {}, "Email (opcional, solo para que te encuentren)", email)] : null,
      err, submit);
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

/* ---------- admin ---------- */
async function adminCard() {
  const box = h("section", { class: "card" });
  const err = h("p", { class: "err", role: "alert" });
  const copy = async (text) => { try { await navigator.clipboard.writeText(text); toast("Copiado"); } catch { toast(text); } };
  const draw = async () => {
    const [{ invites }, { users }] = await Promise.all([api("GET", "/v1/admin/invites"), api("GET", "/v1/admin/users")]);
    const count = h("input", { type: "number", min: 1, max: 20, value: 1 });
    const days = h("input", { type: "number", min: 1, max: 90, value: 7 });
    const status = (i) => (i.usedBy ? `Usado por ${i.usedBy}` : i.expiresAt * 1000 < Date.now() ? "Vencido" : `Vence ${fmtDate(i.expiresAt)}`);
    box.replaceChildren(
      h("h2", {}, "Administración"),
      h("form", { onsubmit: async (e) => { e.preventDefault(); err.textContent = ""; try {
        const r = await api("POST", "/v1/admin/invites", { body: { count: Number(count.value), days: Number(days.value) } });
        await draw(); const f = box.querySelector("[data-fresh]"); f.replaceChildren(...r.codes.map((c) => h("div", { class: "row" }, h("code", {}, c), h("button", { type: "button", onclick: () => copy(c) }, "Copiar"))));
      } catch (ex) { err.textContent = ex.message; } } },
        h("div", { class: "row" }, h("label", {}, "Cantidad", count), h("label", {}, "Días de validez", days), h("button", { class: "btn btn-lime", type: "submit" }, "Crear invitaciones"))),
      h("div", { "data-fresh": "" }),
      err,
      h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Código"), h("th", {}, "Estado"), h("th", {}))),
        h("tbody", {}, invites.map((i) => h("tr", {}, h("td", {}, h("code", {}, i.code)), h("td", {}, status(i)),
          h("td", {}, i.usedBy ? null : h("button", { class: "btn btn-danger", onclick: async () => { try { await api("DELETE", `/v1/admin/invites/${i.code}`); await draw(); } catch (ex) { err.textContent = ex.message; } } }, "Anular")))))),
      h("h2", {}, "Usuarios"),
      h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Usuario"), h("th", {}, "Email"), h("th", {}, "Alta"), h("th", {}))),
        h("tbody", {}, users.map((u) => h("tr", {}, h("td", {}, u.username + (u.isAdmin ? " ★" : "")), h("td", {}, u.email ?? "—"), h("td", {}, fmtDate(u.createdAt)),
          h("td", {}, u.username === me.username ? null : h("button", { onclick: async () => {
            if (!confirm(`¿Resetear la contraseña de ${u.username}? Se cerrarán sus sesiones.`)) return;
            try { const r = await api("POST", `/v1/admin/users/${u.username}/reset-password`); prompt(`Contraseña temporal de ${u.username} (pasásela y que la cambie):`, r.temporaryPassword); } catch (ex) { err.textContent = ex.message; }
          } }, "Resetear clave")))))));
  };
  await draw();
  return box;
}

/* ---------- shell ---------- */
function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "entrar") return { page: "auth", mode: parts[1] === "registro" ? "register" : "login" };
  if (parts[0] === "cuenta") return { page: "account", tab: ["perfil", "skin", "seguridad", "admin"].includes(parts[1]) ? parts[1] : "perfil" };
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

  if (route.page === "account" && !me) { location.hash = "#/entrar"; return; }
  if (route.page === "auth" && me) { location.hash = "#/cuenta"; return; }
  if (route.page === "account" && route.tab === "admin" && !me.isAdmin) { location.hash = "#/cuenta/perfil"; return; }

  drawHeader(route);
  let title = "Litoral Launcher | Tu cuenta para jugar Minecraft con amigos";
  let content;
  if (route.page === "home") content = homeView();
  else if (route.page === "auth") { content = authView(route.mode); title = "Entrar | Litoral Launcher"; }
  else {
    const tabs = [["perfil", "Perfil"], ["skin", "Skin"], ["seguridad", "Seguridad"], me.isAdmin ? ["admin", "Administración"] : null].filter(Boolean);
    const label = Object.fromEntries(tabs)[route.tab];
    title = `${label} | Mi cuenta | Litoral Launcher`;
    const panel = route.tab === "perfil" ? profilePanel() : route.tab === "skin" ? await skinCard() : route.tab === "seguridad" ? securityPanel() : await adminCard();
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

window.addEventListener("hashchange", () => { render().then(() => { window.scrollTo(0, 0); app.focus({ preventScroll: true }); }); });
render();
