// No framework, no innerHTML with user data: everything user-controlled goes through textContent.
const app = document.getElementById("app");
const toastEl = document.getElementById("toast");
const LAUNCHER_URL = "https://github.com/PedroRouge/litoral-launcher/releases/latest";

let token = localStorage.getItem("token");
let me = null;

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
    if (res.status === 401 && token && path !== "/v1/login") { setToken(null); render(); }
    throw new Error(data?.error?.message || `Error ${res.status}`);
  }
  return data;
}

function setToken(t) {
  token = t;
  if (t) localStorage.setItem("token", t); else localStorage.removeItem("token");
}

const fmtDate = (s) => (s ? new Date(s * 1000).toLocaleDateString("es") : "—");

/* ---------- auth ---------- */
function authView() {
  let mode = "login";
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
          setToken(r.token); await render();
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
  const line = (t) => h("span", { class: "ln" }, h("span", {}, t));
  const steps = h("ol", { class: "steps" },
    h("li", {}, h("b", {}, "1"), h("span", {}, "Creá tu cuenta", h("small", {}, "Solo necesitás un usuario y una contraseña."))),
    h("li", {}, h("b", {}, "2"), h("span", {}, "Descargá el launcher", h("small", {}, "Para Windows. Se actualiza solo."))),
    h("li", {}, h("b", {}, "3"), h("span", {}, "Entrá con tu usuario", h("small", {}, "Tu skin se ve en el juego, con tus amigos."))));
  return [
    h("h1", { class: "display hero-title", "aria-label": "Jugá con tu cuenta Litoral" }, line("Jugá con"), line("tu cuenta"), line("Litoral")),
    h("div", { class: "split" },
      h("div", {}, h("p", { class: "lede" }, "Creá tu usuario, elegí tu skin y entrá desde el launcher. Cuentas propias, sin vueltas, para jugar con tus amigos."),
        steps,
        h("div", { class: "row cta" }, h("a", { class: "btn btn-lime", href: LAUNCHER_URL, rel: "noopener" }, "Descargar el launcher"))),
      box),
  ];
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
async function accountView() {
  const skinCard = h("section", { class: "card" });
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
    } catch (ex) { err.textContent = ex.message; upload.disabled = false; }
  } }, "Guardar skin");
  const remove = h("button", { class: "btn btn-danger", onclick: async () => {
    try { await api("DELETE", "/v1/skin"); toast("Skin quitada"); await render(); } catch (ex) { err.textContent = ex.message; }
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
  skinCard.append(h("h2", {}, "Skin"), h("div", { class: "skin" }, h("div", { class: "stage" }, canvas),
    h("div", {}, status, drop, fileInput, h("div", { class: "row" }, radios), h("div", { class: "row" }, upload, skin ? remove : null), err)));
  return skinCard;
}

function profileCard() {
  const err = h("p", { class: "err", role: "alert" });
  const email = h("input", { type: "email", value: me.email ?? "", placeholder: "sin email", autocomplete: "email" });
  const cur = h("input", { type: "password", autocomplete: "current-password", required: true });
  const next = h("input", { type: "password", autocomplete: "new-password", required: true, minlength: 8 });
  return h("section", { class: "card" }, h("h2", {}, "Datos"),
    h("form", { onsubmit: async (e) => { e.preventDefault(); err.textContent = ""; try { await api("PATCH", "/v1/me", { body: { email: email.value || null } }); toast("Email guardado"); } catch (ex) { err.textContent = ex.message; } } },
      h("label", {}, "Email", email), h("div", { class: "row" }, h("button", { type: "submit" }, "Guardar email"))),
    h("hr", { class: "muted" }),
    h("form", { onsubmit: async (e) => { e.preventDefault(); err.textContent = ""; try { const r = await api("POST", "/v1/me/password", { body: { password: cur.value, newPassword: next.value } }); setToken(r.token); cur.value = next.value = ""; toast("Contraseña cambiada"); } catch (ex) { err.textContent = ex.message; } } },
      h("label", {}, "Contraseña actual", cur), h("label", {}, "Contraseña nueva (8+ caracteres)", next), err,
      h("div", { class: "row" }, h("button", { type: "submit" }, "Cambiar contraseña"))));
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
async function render() {
  if (!token) { me = null; app.replaceChildren(...authView()); return; }
  try {
    me = (await api("GET", "/v1/me")).user;
  } catch { app.replaceChildren(...authView()); return; }
  const out = h("button", { class: "btn btn-ghost", onclick: async () => { try { await api("POST", "/v1/logout"); } catch { /* already gone */ } setToken(null); render(); } }, "Salir");
  const dl = h("section", { class: "card c-dl" }, h("h2", {}, "Launcher"),
    h("ol", { class: "steps" },
      h("li", {}, h("b", {}, "1"), h("span", {}, "Descargá el instalador", h("small", {}, "Windows. Se actualiza solo."))),
      h("li", {}, h("b", {}, "2"), h("span", {}, "Abrí el menú de cuenta", h("small", {}, "Abajo a la izquierda, dentro del launcher."))),
      h("li", {}, h("b", {}, "3"), h("span", {}, "Entrá con este usuario", h("small", {}, `Usuario ${me.username} y tu contraseña.`)))),
    h("a", { class: "btn btn-lime", href: LAUNCHER_URL, rel: "noopener" }, "Descargar el launcher"));
  const skin = await accountView(); skin.classList.add("c-skin");
  const data = profileCard(); data.classList.add("c-data");
  const admin = me.isAdmin ? await adminCard() : null; if (admin) admin.classList.add("c-admin");
  app.replaceChildren(
    h("div", { class: "dash-head" },
      h("h1", { class: "display dash-title" }, "Hola, ", h("span", {}, me.username)),
      out),
    h("div", { class: "dash" }, skin, dl, data, admin),
  );
}

render();
