// Administration panel. Loaded only when an administrator opens it. Text from people always goes through textContent.
let h, api, toast, me;

export const SECTIONS = [
  ["usuarios", "Usuarios"], ["registro", "Registro e invitaciones"], ["aviso", "Aviso global"], ["novedades", "Novedades"],
  ["uso", "Uso"], ["reportes", "Reportes"], ["funciones", "Funciones y límites"], ["comunidades", "Comunidades"], ["almacenamiento", "Almacenamiento"], ["acciones", "Acciones"],
];
const MB = 1024 * 1024;
const FEATURES = { voice: ["Voz", "Llamadas y canales de voz"], sharing: ["Servidores compartidos", "Crear, invitar y turnarse"], uploads: ["Archivos en el chat", "Subir archivos; descargar sigue"], communities: ["Comunidades", "Canales de texto y de voz"], reports: ["Reportes de fallos", "Recibir registros enviados desde el launcher"] };
const LIMITS = { maxFileBytes: ["Archivo de chat más grande (MB)", MB], maxWorldBytes: ["Mundo compartido más grande (MB)", MB], communitiesOwned: ["Comunidades propias por cuenta", 1], communitiesJoined: ["Comunidades por cuenta", 1] };
const ACTIONS = {
  "invite.create": "Creó invitaciones", "invite.delete": "Anuló una invitación", "user.block": "Suspendió o bloqueó", "user.unblock": "Levantó la sanción",
  "user.revoke_sessions": "Cerró las sesiones", "user.reset_password": "Restableció la contraseña", "user.grant_admin": "Dio administrador", "user.revoke_admin": "Quitó administrador",
  "settings.update": "Cambió la configuración", "community.rename": "Renombró una comunidad", "community.delete": "Borró una comunidad", "community.remove_member": "Sacó a un miembro",
  "news.create": "Publicó una novedad", "news.update": "Editó una novedad", "news.delete": "Borró una novedad", "storage.cleanup": "Limpió el almacenamiento", "report.update": "Actualizó un reporte", "report.delete": "Borró un reporte",
};

const NOT_MEASURED = {
  "Workers requests per day (Cloudflare dashboard)": "Pedidos diarios al servidor (se ven en el panel de Cloudflare)",
  "D1 rows read and written per day (Cloudflare dashboard)": "Filas leídas y escritas por día en la base (panel de Cloudflare)",
  "Download traffic of chat files and skins (Supabase dashboard)": "Tráfico de descarga de archivos y skins (panel de Supabase)",
  "Voice relay minutes (LiveKit dashboard)": "Minutos de voz retransmitida (panel de LiveKit)",
  "Players without an account and offline play": "Jugadores sin cuenta y partidas sin conexión",
};
const REPORT_STATUS = { new: "Nuevo", seen: "Visto", fixed: "Resuelto", ignored: "Ignorado" };
const bytes = (n) => (Number(n) ? size(Number(n)) : "0 KB");
const onOff = (v) => (v === "true" ? "encendido" : "apagado");
const DETAIL = {
  count: (v) => `invitaciones: ${v}`, days: (v) => `días: ${v}`, ban: () => "bloqueo permanente",
  registrationOpen: (v) => `registro ${v === "true" ? "abierto" : "cerrado"}`,
  voice: (v) => `voz: ${onOff(v)}`, sharing: (v) => `servidores compartidos: ${onOff(v)}`, uploads: (v) => `archivos en el chat: ${onOff(v)}`, communities: (v) => `comunidades: ${onOff(v)}`, reports: (v) => `reportes de fallos: ${onOff(v)}`,
  status: (v) => `estado: ${REPORT_STATUS[v] ?? v}`, note: (v) => (v === "cleared" ? "nota quitada" : "nota guardada"),
  maxFileBytes: (v) => `archivo de chat más grande: ${bytes(v)}`, maxWorldBytes: (v) => `mundo compartido más grande: ${bytes(v)}`,
  communitiesOwned: (v) => `comunidades propias por cuenta: ${v}`, communitiesJoined: (v) => `comunidades por cuenta: ${v}`,
  minVersion: (v) => (v === "null" ? "sin versión mínima" : `versión mínima: ${v}`),
  notice: (v) => (v === "cleared" ? "aviso quitado" : "aviso publicado"),
  userId: (v) => `miembro n.º ${v}`, chat: (v) => `chat liberado: ${bytes(v)}`, worlds: (v) => `mundos liberados: ${bytes(v)}`,
};
/** The record stores compact English pairs; show them as words. */
const readable = (detail) => detail.split(" ").map((part) => {
  const [key, value] = part.split("=");
  return DETAIL[key]?.(value) ?? part;
}).join(" · ");
const day = (s) => (s ? new Date(s * 1000).toLocaleDateString("es") : "nunca");
const when = (s) => new Date(s * 1000).toLocaleString("es", { dateStyle: "short", timeStyle: "short" });
const size = (b) => (b >= 1024 * MB ? `${(b / 1024 / MB).toFixed(1)} GB` : b >= MB ? `${(b / MB).toFixed(1)} MB` : `${Math.ceil(b / 1024)} KB`);
const url = encodeURIComponent;

const card = (title, ...kids) => h("section", { class: "card" }, title ? h("h2", {}, title) : null, ...kids);
const muted = (t) => h("p", { class: "muted small" }, t);
const empty = (title, text) => h("div", { class: "empty" }, h("b", {}, title), text ? h("p", { class: "muted small" }, text) : null);
const field = (label, input) => h("label", {}, label, input);
const btn = (label, onclick, cls = "") => h("button", { type: "button", class: cls, onclick }, label);
const badge = (text, tone) => h("span", { class: `badge ${tone ?? ""}` }, text);

/** Runs an action, disabling the control meanwhile; failures show as a toast so no form is lost. */
async function run(control, job) {
  if (control) control.disabled = true;
  try { await job(); } catch (ex) { toast(ex.message); } finally { if (control) control.disabled = false; }
}

/** Confirmation, optionally with fields. Resolves with the form values, or null on cancel. */
function ask({ title, text, ok, danger, fields = [], cancel = "Cancelar" }) {
  return new Promise((done) => {
    let result = null;
    const form = h("form", { method: "dialog", onsubmit: (e) => { e.preventDefault(); result = Object.fromEntries(new FormData(form)); dlg.close(); } },
      h("h2", { id: "ask-title" }, title),
      text ? h("p", { class: "muted" }, text) : null,
      fields,
      h("div", { class: "row end" }, cancel ? btn(cancel, () => dlg.close(), "btn btn-ghost") : null, h("button", { type: "submit", class: `btn ${danger ? "btn-danger" : "btn-lime"}` }, ok)));
    const dlg = h("dialog", { class: "ask", "aria-labelledby": "ask-title" }, form);
    dlg.addEventListener("close", () => { dlg.remove(); done(result); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

/** A box that shows loading, then the content, or the error with a retry. Call `reload` after a change. */
function loader(load, draw) {
  const box = h("div", { class: "stack wide", "aria-live": "polite" });
  const reload = async (quiet) => {
    if (!quiet) box.replaceChildren(h("div", { class: "card skeleton", "aria-label": "Cargando", role: "status" }, h("i"), h("i"), h("i")));
    try { const data = await load(); box.replaceChildren(...[draw(data, () => reload(true))].flat().filter(Boolean)); }
    catch (ex) { box.replaceChildren(card(null, h("p", { class: "err", role: "alert" }, ex.message), h("div", { class: "row" }, btn("Reintentar", () => reload())))); }
  };
  reload();
  return box;
}

const usersView = () => loader(() => api("GET", "/v1/admin/users"), ({ users }, reload) => {
  const list = h("ul", { class: "rows" });
  const search = h("input", { type: "search", placeholder: "Buscar por usuario o email", "aria-label": "Buscar usuario", oninput: () => paint() });
  const act = (control, path, method, body, done) => run(control, async () => { const r = await api(method, path, { body }); toast(done); await reload(); return r; });
  const row = (u) => {
    const base = `/v1/admin/users/${url(u.username)}`;
    const self = u.username === me.username;
    const blocked = u.blocked;
    const actions = self ? null : h("div", { class: "row actions" },
      blocked
        ? btn("Levantar sanción", async (e) => { const c = e.currentTarget; if (await ask({ title: `¿Levantar la sanción de ${u.username}?`, ok: "Levantar" })) act(c, `${base}/block`, "DELETE", undefined, "Sanción levantada"); })
        : !u.isAdmin ? btn("Suspender o bloquear", async (e) => {
          const c = e.currentTarget;
          const v = await ask({ title: `Suspender a ${u.username}`, text: "La persona ve el motivo y la fecha. Se cierran sus sesiones y sale de llamadas y voz.", ok: "Aplicar", danger: true, fields: [
            field("Motivo (se le muestra)", h("textarea", { name: "reason", required: true, maxlength: 200, rows: 3 })),
            field("Duración en días (1 a 365). Vacío: bloqueo permanente", h("input", { type: "number", name: "days", min: 1, max: 365 }))] });
          if (v) act(c, `${base}/block`, "POST", { reason: v.reason, ...(v.days ? { days: Number(v.days) } : {}) }, "Sanción aplicada");
        }, "btn-danger") : null,
      btn("Cerrar sesiones", async (e) => { const c = e.currentTarget; if (await ask({ title: `¿Cerrar las sesiones de ${u.username}?`, text: "Tiene que volver a entrar en la web y en el launcher.", ok: "Cerrar sesiones", danger: true })) act(c, `${base}/sessions/revoke`, "POST", undefined, "Sesiones cerradas"); }),
      !u.isAdmin && !u.wasAdmin ? btn("Contraseña temporal", async (e) => {
        const c = e.currentTarget;
        if (!(await ask({ title: `¿Restablecer la contraseña de ${u.username}?`, text: "Vence a las 24 horas y solo sirve para elegir una nueva. Sus mensajes privados y adjuntos anteriores dejan de verse en su cuenta para siempre (sus amigos los conservan). Queda un aviso con la fecha.", ok: "Restablecer", danger: true }))) return;
        run(c, async () => {
          const r = await api("POST", `${base}/reset-password`);
          await ask({ title: `Contraseña temporal de ${r.username}`, text: `Pasásela por un medio privado. Vence el ${when(r.expiresAt)} y no se vuelve a mostrar.`, ok: "Listo", cancel: null, fields: [
            h("div", { class: "row" }, h("code", {}, r.temporaryPassword), btn("Copiar", async () => { try { await navigator.clipboard.writeText(r.temporaryPassword); toast("Copiado"); } catch { toast("Copiala a mano"); } }, "btn btn-ghost"))] });
        });
      }) : null,
      u.isAdmin
        ? btn("Quitar admin", async (e) => { const c = e.currentTarget; if (await ask({ title: `¿Quitar administrador a ${u.username}?`, ok: "Quitar", danger: true })) act(c, `${base}/role`, "PUT", { admin: false }, "Ya no es admin"); })
        : !blocked ? btn("Dar admin", async (e) => { const c = e.currentTarget; if (await ask({ title: `¿Dar administrador a ${u.username}?`, text: "Va a poder sancionar, borrar comunidades y cambiar la configuración.", ok: "Dar admin", danger: true })) act(c, `${base}/role`, "PUT", { admin: true }, "Ahora es admin"); }) : null);
    return h("li", {},
      h("details", {},
        h("summary", {}, h("b", {}, u.username), u.isAdmin ? badge("Admin", "lime") : null, self ? badge("Vos") : null,
          blocked ? badge(blocked.until ? `Suspendida hasta ${day(blocked.until)}` : "Bloqueada", "red") : null,
          h("small", {}, `Última vez: ${day(u.lastSeen)}`)),
        h("p", { class: "muted small" }, `${u.email ?? "Sin email"} · Alta ${day(u.createdAt)}`),
        blocked ? h("p", { class: "small" }, `Motivo: ${blocked.reason ?? "sin motivo"}`) : null,
        actions ?? muted("Tu cuenta se administra desde Perfil y Seguridad.")));
  };
  const paint = () => {
    const q = search.value.trim().toLowerCase();
    const shown = users.filter((u) => !q || u.username.toLowerCase().includes(q) || (u.email ?? "").toLowerCase().includes(q));
    list.replaceChildren(...(shown.length ? shown.map(row) : [h("li", {}, empty("Nadie coincide", "Probá con otro nombre o email."))]));
  };
  paint();
  return card(`Usuarios (${users.length})`, search, list);
});

const registroView = () => loader(
  async () => Promise.all([api("GET", "/v1/admin/settings"), api("GET", "/v1/admin/invites")]),
  ([{ settings }, { invites }], reload) => {
    const count = h("input", { type: "number", min: 1, max: 20, value: 1 });
    const days = h("input", { type: "number", min: 1, max: 90, value: 7 });
    const fresh = h("div", { "data-fresh": "" });
    const copy = async (t) => { try { await navigator.clipboard.writeText(t); toast("Copiado"); } catch { toast(t); } };
    const state = (i) => (i.usedBy ? `Usado por ${i.usedBy}` : i.expiresAt * 1000 < Date.now() ? "Vencido" : `Vence ${day(i.expiresAt)}`);
    const list = h("ul", { class: "rows" });
    const paint = (items) => list.replaceChildren(...(items.length ? items.map((i) => h("li", { class: "line" }, h("code", {}, i.code), h("span", { class: "muted small grow" }, state(i)),
      i.usedBy ? null : btn("Anular", async (e) => { const c = e.currentTarget; if (await ask({ title: "¿Anular esta invitación?", ok: "Anular", danger: true })) run(c, async () => { await api("DELETE", `/v1/admin/invites/${url(i.code)}`); await reload(); }); }, "btn-danger"))) : [h("li", {}, empty("No hay invitaciones"))]));
    paint(invites);
    return [
      card("Registro", h("p", {}, settings.registrationOpen ? "Abierto: cualquiera puede crear una cuenta." : "Cerrado: solo con código de invitación."),
        h("div", { class: "row" }, btn(settings.registrationOpen ? "Cerrar el registro" : "Abrir el registro", async (e) => {
          const c = e.currentTarget;
          if (await ask({ title: settings.registrationOpen ? "¿Cerrar el registro?" : "¿Abrir el registro a cualquiera?", ok: settings.registrationOpen ? "Cerrar" : "Abrir" }))
            run(c, async () => { await api("PATCH", "/v1/admin/settings", { body: { registrationOpen: !settings.registrationOpen } }); toast("Guardado"); await reload(); });
        }))),
      card("Invitaciones",
        h("form", { onsubmit: (e) => { e.preventDefault(); run(e.submitter, async () => {
          const r = await api("POST", "/v1/admin/invites", { body: { count: Number(count.value), days: Number(days.value) } });
          fresh.replaceChildren(...r.codes.map((c) => h("div", { class: "row" }, h("code", {}, c), btn("Copiar", () => copy(c)))));
          paint((await api("GET", "/v1/admin/invites")).invites);
        }); } }, h("div", { class: "row fields" }, field("Cantidad", count), field("Días de validez", days)), h("div", { class: "row" }, h("button", { class: "btn btn-lime", type: "submit" }, "Crear invitaciones"))),
        fresh, list),
    ];
  });

const save = async (body, reload, done = "Guardado") => { await api("PATCH", "/v1/admin/settings", { body }); toast(done); await reload(); };

const avisoView = () => loader(() => api("GET", "/v1/admin/settings"), ({ settings }, reload) => {
  const n = settings.notice;
  const text = h("textarea", { required: true, maxlength: 200, rows: 3 });
  const level = h("select", {}, h("option", { value: "info" }, "Información"), h("option", { value: "warning" }, "Advertencia"));
  const hours = h("input", { type: "number", min: 1, max: 720, placeholder: "sin vencimiento" });
  return [
    card("Aviso publicado", n
      ? [h("p", { class: "band-preview", "data-level": n.level }, n.text), muted(n.expiresAt ? `Vence el ${when(n.expiresAt)}` : "Sin vencimiento"),
        h("div", { class: "row" }, btn("Quitar aviso", async (e) => { const c = e.currentTarget; if (await ask({ title: "¿Quitar el aviso?", ok: "Quitar", danger: true })) run(c, () => save({ notice: null }, reload, "Aviso quitado")); }, "btn-danger"))]
      : empty("No hay aviso", "Lo que publiques aparece como una banda en la web y en el launcher.")),
    card(n ? "Reemplazar" : "Publicar un aviso", h("form", { onsubmit: (e) => { e.preventDefault(); run(e.submitter, () => save({ notice: { text: text.value, level: level.value, ...(hours.value ? { hours: Number(hours.value) } : {}) } }, reload, "Aviso publicado")); } },
      field("Texto (hasta 200 caracteres)", text), h("div", { class: "row fields" }, field("Tipo", level), field("Vence en (horas)", hours)),
      h("div", { class: "row" }, h("button", { class: "btn btn-lime", type: "submit" }, "Publicar")))),
  ];
});

const novedadesView = () => loader(() => api("GET", "/v1/news"), ({ news }, reload) => {
  let editing = null;
  const title = h("input", { type: "text", required: true, maxlength: 80 });
  const body = h("textarea", { required: true, maxlength: 2000, rows: 7 });
  const link = h("input", { type: "url", placeholder: "https://", pattern: "https://.*" });
  const heading = h("h2", {}, "Nueva novedad");
  const submit = h("button", { class: "btn btn-lime", type: "submit" }, "Publicar");
  const cancel = btn("Cancelar edición", () => edit(null)); cancel.hidden = true;
  const edit = (n) => {
    editing = n;
    title.value = n?.title ?? ""; body.value = n?.body ?? ""; link.value = n?.link ?? "";
    heading.textContent = n ? "Editar novedad" : "Nueva novedad"; submit.textContent = n ? "Guardar cambios" : "Publicar"; cancel.hidden = !n;
    if (n) { title.focus(); title.scrollIntoView({ block: "center" }); }
  };
  const form = h("section", { class: "card" }, heading, h("form", { onsubmit: (e) => { e.preventDefault(); run(submit, async () => {
    const data = { title: title.value, body: body.value, link: link.value || (editing ? null : undefined) };
    await api(editing ? "PATCH" : "POST", editing ? `/v1/admin/news/${editing.id}` : "/v1/admin/news", { body: data });
    toast(editing ? "Novedad guardada" : "Novedad publicada"); await reload();
  }); } }, field("Título", title), field("Texto", body), field("Enlace (opcional)", link), h("div", { class: "row" }, submit, cancel)));
  const list = card("Publicadas", news.length ? h("ul", { class: "rows" }, news.map((n) => h("li", {},
    h("details", {}, h("summary", {}, h("b", {}, n.title), h("small", {}, day(n.createdAt))),
      h("p", { class: "small pre" }, n.body), n.link ? muted(n.link) : null,
      h("div", { class: "row actions" }, btn("Editar", () => edit(n)),
        btn("Borrar", async (e) => { const c = e.currentTarget; if (await ask({ title: "¿Borrar esta novedad?", text: n.title, ok: "Borrar", danger: true })) run(c, async () => { await api("DELETE", `/v1/admin/news/${n.id}`); toast("Novedad borrada"); await reload(); }); }, "btn-danger")))))) : empty("Todavía no hay novedades", "La primera aparece en la pantalla de inicio del launcher."));
  return [form, list];
});

const usoView = () => loader(() => api("GET", "/v1/admin/usage"), (u, reload) => {
  const stats = (rows) => h("dl", { class: "stats" }, rows.map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, String(v)))));
  const quota = (label, q, bytes) => {
    const f = bytes ? size : (n) => n.toLocaleString("es");
    return h("div", { class: "quota" }, h("div", { class: "line" }, h("span", { class: "grow" }, label), h("span", { class: "muted small" }, q.used == null ? "sin dato" : `${f(q.used)} de ${f(q.limit)}`)),
      h("progress", { max: q.limit, value: q.used ?? 0, "aria-label": label }));
  };
  return [
    card("Cuentas", stats([["Total", u.users.total], ["Activas hoy", u.users.activeDay], ["En 7 días", u.users.activeWeek], ["En 30 días", u.users.activeMonth], ["Nuevas en 7 días", u.users.newWeek], ["Sancionadas", u.users.blocked]]),
      muted("Activa: el launcher avisó presencia en ese período.")),
    card("Ahora", stats([["En canales de voz", u.now.inVoice], ["En llamadas", u.now.inCalls], ["Comunidades", u.content.communities], ["Servidores compartidos", u.content.sharedServers]]),
      h("div", { class: "row" }, btn("Actualizar", () => reload()))),
    card("Cuotas", quota("Base de datos", u.quotas.databaseBytes, true), quota("Archivos de chat", u.quotas.chatFileBytes, true), quota("Mundos compartidos", u.quotas.worldFileBytes, true),
      quota("Descarga de mundos este mes", u.quotas.worldDownloadBytesMonth, true), quota("Búsquedas en el catálogo hoy", u.quotas.catalogRequestsDay, false)),
    card("No se mide", h("ul", { class: "plain" }, u.notMeasured.map((t) => h("li", { class: "muted small" }, NOT_MEASURED[t] ?? "Otra métrica fuera de este panel")))),
  ];
});

const funcionesView = () => loader(() => api("GET", "/v1/admin/settings"), ({ settings, limitRules }, reload) => {
  const switches = Object.entries(FEATURES).map(([key, [name, hint]]) => {
    const on = settings.features[key];
    return h("li", { class: "line" }, h("span", { class: "grow" }, h("b", {}, name), h("small", { class: "muted" }, hint)),
      h("button", { type: "button", role: "switch", "aria-checked": String(on), "aria-label": name, class: "switch", onclick: async (e) => {
        const c = e.currentTarget;
        if (on && !(await ask({ title: `¿Apagar ${name.toLowerCase()}?`, text: "Se apaga para todos en menos de 30 segundos. No se borra nada.", ok: "Apagar", danger: true }))) return;
        run(c, () => save({ features: { [key]: !on } }, reload, on ? "Apagado" : "Encendido"));
      } }, h("i")));
  });
  const inputs = Object.entries(LIMITS).map(([key, [label, unit]]) => {
    const r = limitRules[key];
    return [key, unit, h("input", { type: "number", required: true, min: Math.ceil(r.min / unit), max: Math.floor(r.max / unit), value: Math.round(settings.limits[key] / unit) }), label];
  });
  const version = h("input", { type: "text", inputmode: "decimal", placeholder: "sin mínima", pattern: "\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}", value: settings.minVersion ?? "" });
  return [
    card("Interruptores", h("ul", { class: "rows" }, switches)),
    card("Límites", h("form", { onsubmit: (e) => { e.preventDefault(); run(e.submitter, () => save({ limits: Object.fromEntries(inputs.map(([k, unit, i]) => [k, Number(i.value) * unit])) }, reload)); } },
      inputs.map(([, , input, label]) => field(`${label}, de ${input.min} a ${input.max}`, input)),
      h("div", { class: "row" }, h("button", { class: "btn btn-lime", type: "submit" }, "Guardar límites")))),
    card("Versión mínima del launcher", muted("Las versiones anteriores dejan de usar las funciones en línea hasta actualizar. No la subas por encima de la última publicada."),
      h("form", { onsubmit: async (e) => {
        e.preventDefault(); const c = e.submitter; const v = version.value.trim();
        if (v && !(await ask({ title: `¿Exigir la versión ${v}?`, text: "Comprobá que esté publicada.", ok: "Exigir", danger: true }))) return;
        run(c, () => save({ minVersion: v || null }, reload));
      } }, field("Versión (x.y.z). Vacío: sin mínima", version), h("div", { class: "row" }, h("button", { type: "submit" }, "Guardar versión")))),
  ];
});

const comunidadesView = () => {
  const list = h("ul", { class: "rows" });
  const more = btn("Ver más", () => page(more)); more.hidden = true;
  let after = 0;
  const item = (c) => {
    const li = h("li", {});
    const base = `/v1/admin/communities/${c.id}`;
    const name = h("b", {}, c.name);
    const inside = h("div", {});
    const open = () => inside.replaceChildren(loader(() => api("GET", base), (d, reload) => h("div", {},
      h("ul", { class: "rows inner" }, d.members.map((m) => h("li", { class: "line" }, h("span", { class: "grow" }, m.username), m.owner ? badge("Dueño", "lime") : m.invited ? badge("Invitado") : null,
        m.owner ? null : btn("Sacar", async (e) => { const el = e.currentTarget; if (await ask({ title: `¿Sacar a ${m.username} de ${d.name}?`, ok: "Sacar", danger: true })) run(el, async () => { await api("DELETE", `${base}/members/${url(m.username)}`); await reload(); }); }, "btn-danger")))),
      h("div", { class: "row actions" },
        btn("Renombrar", async (e) => { const el = e.currentTarget; const v = await ask({ title: "Renombrar comunidad", ok: "Guardar", fields: [field("Nombre", h("input", { type: "text", name: "name", required: true, maxlength: 40, value: name.textContent }))] }); if (v) run(el, async () => { await api("PATCH", base, { body: { name: v.name } }); name.textContent = v.name; toast("Renombrada"); await reload(); }); }),
        btn("Borrar comunidad", async (e) => { const el = e.currentTarget; if (await ask({ title: `¿Borrar ${name.textContent}?`, text: "Se borran sus canales, mensajes y archivos para todos. No se puede deshacer.", ok: "Borrar", danger: true })) run(el, async () => { await api("DELETE", base); li.remove(); toast("Comunidad borrada"); }); }, "btn-danger")))));
    const details = h("details", {}, h("summary", {}, name, h("small", {}, `${c.members} miembros · de ${c.owner}`)), inside);
    details.addEventListener("toggle", () => { if (details.open && !inside.firstChild) open(); });
    li.append(details);
    return li;
  };
  const page = (control) => run(control, async () => {
    const { communities } = await api("GET", `/v1/admin/communities${after ? `?after=${after}` : ""}`);
    if (!after) list.replaceChildren();
    list.append(...communities.map(item));
    if (!after && !communities.length) list.append(h("li", {}, empty("No hay comunidades")));
    after = communities.at(-1)?.id ?? after;
    more.hidden = communities.length < 50;
  });
  list.append(h("li", { class: "muted", role: "status" }, "Cargando…"));
  page(null);
  return card("Comunidades", muted("Se ven nombres y miembros. Los mensajes y archivos no."), list, h("div", { class: "row" }, more, btn("Recargar", () => { after = 0; page(null); })));
};

const almacenamientoView = () => {
  const out = h("p", { role: "status" });
  return card("Limpieza de almacenamiento",
    muted("Borra ahora lo vencido: archivos y mensajes de chat de más de 30 días y mundos compartidos ya entregados o vencidos. También se hace solo cada día."),
    h("div", { class: "row" }, btn("Limpiar ahora", async (e) => {
      const c = e.currentTarget;
      if (!(await ask({ title: "¿Limpiar el almacenamiento?", text: "Lo que ya venció se borra y no se recupera.", ok: "Limpiar", danger: true }))) return;
      out.textContent = "Limpiando…";
      run(c, async () => {
        try { const { freed } = await api("POST", "/v1/admin/storage/cleanup"); out.textContent = `Listo: ${size(freed.chatBytes)} de chat y ${size(freed.worldBytes)} de mundos.`; }
        catch (ex) { out.textContent = ""; throw ex; }
      });
    }, "btn-danger")), out);
};

const accionesView = () => {
  const list = h("ul", { class: "rows" });
  const more = btn("Ver anteriores", () => page(more)); more.hidden = true;
  let before = 0;
  const page = (control) => run(control, async () => {
    const { entries } = await api("GET", `/v1/admin/audit${before ? `?before=${before}` : ""}`);
    if (!before) list.replaceChildren();
    list.append(...entries.map((a) => h("li", {},
      h("div", { class: "line" }, h("span", { class: "grow" }, h("b", {}, a.actor ?? "Cuenta borrada"), ` ${(ACTIONS[a.action] ?? a.action).toLowerCase()}`, a.targetType === "user" ? `: ${a.targetUser ?? "cuenta borrada"}` : ""), h("small", { class: "muted" }, when(a.at))),
      a.detail ? h("small", { class: "muted" }, readable(a.detail)) : null)));
    if (!before && !entries.length) list.append(h("li", {}, empty("Sin acciones todavía")));
    before = entries.at(-1)?.id ?? before;
    more.hidden = entries.length < 100;
  });
  list.append(h("li", { class: "muted", role: "status" }, "Cargando…"));
  page(null);
  return card("Registro de acciones", muted("Quién hizo qué y cuándo, sin contenido de mensajes. Se guarda 180 días."), list, h("div", { class: "row" }, more));
};

const reportesView = () => {
  const f = { status: "", reason: "", os: "", q: "" };
  const query = (extra = {}) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...f, ...extra })) if (v) p.set(k, String(v));
    const s = p.toString();
    return `/v1/admin/reports${s ? `?${s}` : ""}`;
  };
  // A search that the server refuses (bad code) must not take the whole view down: it shows next to the box.
  let searchError = "";
  let attempted = "";
  const load = async () => {
    try { const data = await api("GET", query()); if (!attempted) searchError = ""; return data; }
    catch (ex) {
      if (!f.q) throw ex;
      searchError = ex.message; attempted = f.q; f.q = "";
      return api("GET", query());
    }
  };
  return loader(load, ({ reports, facets }, reload) => {
    const list = h("ul", { class: "rows" });
    let last = 0;
    const more = btn("Ver anteriores", () => run(more, async () => { const next = await api("GET", query({ before: last })); add(next.reports); }));
    const add = (items) => {
      list.append(...items.map(row));
      last = items.at(-1)?.id ?? last;
      more.hidden = items.length < 50;
    };
    // Chips, not bullets: the active filter is pressed (lime) and a second tap lifts it.
    const facet = (title, pairs, key) => h("div", {}, h("b", { class: "small" }, title),
      pairs.length ? h("div", { class: "row", role: "group", "aria-label": title }, pairs.map(([k, n]) => {
        const label = `${k || "sin dato"} · ${n}`;
        if (!key || !k) return badge(label);
        const on = f[key] === k;
        return h("button", { type: "button", class: `btn ${on ? "btn-lime" : "btn-ghost"}`, "aria-pressed": on ? "true" : "false", onclick: () => { f[key] = on ? "" : k; attempted = ""; reload(); } }, label);
      })) : muted("Sin datos"));
    // The text of a report is written by strangers: it only ever goes in through textContent (h appends text nodes).
    const detail = (r, box, refresh) => run(null, async () => {
      const d = await api("GET", `/v1/admin/reports/${r.id}`);
      const status = h("select", { "aria-label": "Estado" }, Object.entries(REPORT_STATUS).map(([v, l]) => h("option", { value: v, selected: v === d.status }, l)));
      const note = h("textarea", { maxlength: 500, rows: 2, "aria-label": "Nota interna", placeholder: "Nota interna (no la ve quien envió el reporte)" });
      note.value = d.note ?? "";
      const meta = [d.os, d.osVersion, d.arch, d.distro, d.session, d.pkg, d.gpu, d.clientTag, d.mcVersion, d.lang].filter(Boolean).join(" · ");
      box.replaceChildren(
        muted(`${meta} · versión ${d.launcherVersion} · ${size(d.bodyBytes)}`),
        d.comment ? h("p", { class: "small pre" }, `Comentario: ${d.comment}`) : null,
        h("pre", { class: "logbox", tabindex: 0, "aria-label": "Contenido del reporte" }, d.body),
        h("div", { class: "row fields" }, field("Estado", status), field("Nota", note)),
        h("div", { class: "row actions" },
          btn("Guardar", (e) => run(e.currentTarget, async () => { await api("PATCH", `/v1/admin/reports/${r.id}`, { body: { status: status.value, note: note.value } }); toast("Reporte actualizado"); refresh(); })),
          btn("Copiar", async () => { try { await navigator.clipboard.writeText(`${d.code}\n${meta}\n\n${d.body}`); toast("Copiado"); } catch { toast("Copialo a mano"); } }, "btn btn-ghost"),
          btn("Borrar", async (e) => { const c = e.currentTarget; if (await ask({ title: `¿Borrar el reporte ${d.code}?`, text: "No se puede deshacer. Queda anotado en el registro de acciones.", ok: "Borrar", danger: true })) run(c, async () => { await api("DELETE", `/v1/admin/reports/${r.id}`); toast("Reporte borrado"); refresh(); }); }, "btn-danger")));
    });
    const row = (r) => {
      const box = h("div", { class: "stack" }, muted("Cargando…"));
      let loaded = false;
      return h("li", {}, h("details", { ontoggle: (e) => { if (e.currentTarget.open && !loaded) { loaded = true; detail(r, box, () => reload(true)); } } },
        h("summary", {}, h("b", {}, r.code), badge(REPORT_STATUS[r.status] ?? r.status, r.status === "new" ? "lime" : ""), r.reason ? badge(r.reason, "red") : null,
          h("small", {}, `${r.os}${r.distro ? ` ${r.distro}` : ""} · ${r.launcherVersion} · ${when(r.createdAt)}`)),
        box));
    };
    const status = h("select", { "aria-label": "Filtrar por estado", onchange: (e) => { f.status = e.currentTarget.value; reload(); } },
      h("option", { value: "" }, "Todos los estados"), Object.entries(REPORT_STATUS).map(([v, l]) => h("option", { value: v, selected: f.status === v }, l)));
    const code = h("input", { type: "search", placeholder: "Buscar por código (LR-…)", "aria-label": "Buscar por código", value: attempted || f.q, maxlength: 11, "aria-describedby": "report-q-err" });
    const errEl = h("p", { class: "err small", id: "report-q-err", role: "alert", hidden: !searchError }, searchError);
    const filtered = f.status || f.reason || f.os || f.q || attempted;
    const filters = h("form", { class: "row fields", onsubmit: (e) => {
      e.preventDefault();
      const q = code.value.trim().toUpperCase();
      // Same alphabet as the server (Crockford: no I, L, O, U): refuse a malformed code here, with no request.
      if (q && !/^LR-[0-9A-HJKMNP-TV-Z]{8}$/.test(q)) { errEl.textContent = "El código tiene la forma LR- y 8 letras o números (sin I, L, O ni U)."; errEl.hidden = false; code.setAttribute("aria-invalid", "true"); code.focus(); return; }
      attempted = ""; searchError = ""; f.q = q; reload();
    } }, status, code, h("button", { type: "submit" }, "Buscar"),
      filtered ? btn("Quitar filtros", () => { Object.assign(f, { status: "", reason: "", os: "", q: "" }); attempted = ""; searchError = ""; reload(); }, "btn btn-ghost") : null);
    add(reports);
    return [
      card("Últimos 7 días", h("div", { class: "stack" }, facet("Motivo", facets.reason, "reason"), facet("Sistema", facets.os, "os"), facet("Versión del launcher", facets.launcherVersion, null)),
        muted("Tocá un motivo o un sistema para filtrar. Los reportes se borran a los 30 días.")),
      card("Reportes", filters, errEl, reports.length ? list : empty(filtered ? "Nada coincide" : "Sin reportes", filtered ? "Probá con otros filtros." : "Aparecen cuando alguien usa «Enviar registro» en el launcher."), h("div", { class: "row" }, more)),
    ];
  });
};

const VIEWS = { usuarios: usersView, registro: registroView, aviso: avisoView, novedades: novedadesView, uso: usoView, reportes: reportesView, funciones: funcionesView, comunidades: comunidadesView, almacenamiento: almacenamientoView, acciones: accionesView };

export function adminPanel(deps, section) {
  ({ h, api, toast, me } = deps);
  const nav = h("nav", { class: "sub-nav", "aria-label": "Administración" }, SECTIONS.map(([k, l]) => h("a", { href: `#/cuenta/admin/${k}`, "aria-current": k === section ? "page" : false, onclick: () => document.getElementById("toast")?.classList.remove("show") }, l)));
  return h("div", { class: "stack wide" }, nav, VIEWS[section]());
}
