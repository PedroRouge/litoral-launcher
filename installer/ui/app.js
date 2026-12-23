(() => {
  const T = window.__TAURI__;
  const { invoke } = T.core;
  const win = T.window.getCurrentWindow();
  const es = (navigator.language || "es").toLowerCase().startsWith("es");
  const t = (en, esText) => (es ? esText : en);
  const $ = (id) => document.getElementById(id);
  document.documentElement.lang = es ? "es" : "en";

  const text = {
    "ready-a": t("Install", "Instalá"), "ready-b": "Litoral Launcher",
    "ready-p": t("Minecraft, mods and your friends in one place. It takes about a minute.", "Minecraft, mods y tus amigos en un solo lugar. Tarda alrededor de un minuto."),
    "path-label": t("Install location", "Carpeta de instalación"), change: t("Change", "Cambiar"),
    install: t("Install", "Instalar"),
    "work-a": t("Installing", "Instalando"), "work-b": "Litoral Launcher",
    "done-a": t("All", "Todo"), "done-b": t("set", "listo"),
    open: t("Open Litoral Launcher", "Abrir Litoral Launcher"), "done-close": t("Close", "Cerrar"),
    "err-a": t("Something", "Algo"), "err-b": t("went wrong", "salió mal"),
    retry: t("Try again", "Reintentar"), "err-close": t("Close", "Cerrar"),
  };
  for (const [id, v] of Object.entries(text)) $(id).textContent = v;

  const STEPS = [
    ["fetch", t("Finding the latest version", "Buscando la última versión")],
    ["download", t("Downloading", "Descargando")],
    ["verify", t("Checking the signature", "Verificando la firma")],
    ["install", t("Installing", "Instalando")],
  ];
  $("steps").innerHTML = STEPS.map(([id, label]) => `<li data-id="${id}" data-state="todo">${label}</li>`).join("");

  const errors = {
    network: t("Could not download Litoral Launcher. Check your connection and try again.", "No se pudo descargar Litoral Launcher. Revisá tu conexión y probá de nuevo."),
    signature: t("The download did not pass the security check, so it was not installed. Try again in a moment.", "La descarga no pasó la verificación de seguridad, por eso no se instaló. Probá de nuevo en un momento."),
    install: t("The installation did not finish. Close other copies of the launcher and try again.", "La instalación no terminó. Cerrá otras copias del launcher y probá de nuevo."),
  };

  let ver = "", defaultDir = "", dir = "", installedExe = null, exe = null;
  const show = (id) => { for (const s of document.querySelectorAll(".screen")) s.hidden = s.id !== `s-${id}`; };
  const fmt = (b) => (b / 1048576).toFixed(1) + " MB";

  function renderPath() {
    $("path-value").textContent = dir; $("path-value").title = dir;
    $("path-note").textContent = installedExe && dir === defaultDir ? t("Already installed here. This will update it.", "Ya está instalado acá. Se va a actualizar.") : "";
  }

  function setStep(id, version) {
    let seen = false;
    for (const li of $("steps").children) {
      if (li.dataset.id === id) { li.dataset.state = "active"; seen = true; } else li.dataset.state = seen ? "todo" : "done";
    }
    const track = document.querySelector(".bar-track");
    track.dataset.indeterminate = id === "download" ? "false" : "true";
    if (id === "download") { $("fill").style.width = "0%"; if (version) { ver = version; $("work-detail").textContent = `v${version}`; } }
    if (id === "verify" || id === "install") $("fill").style.width = "";
  }

  async function run() {
    show("work"); setStep("fetch"); $("work-detail").textContent = "";
    try {
      exe = await invoke("install", { dir: dir === defaultDir ? null : dir });
      for (const li of $("steps").children) li.dataset.state = "done";
      $("done-p").textContent = t("Litoral Launcher is installed. You can find it in your Start menu and on the desktop.", "Litoral Launcher quedó instalado. Lo encontrás en el menú Inicio y en el escritorio.");
      show("done"); $("open").focus();
    } catch (e) {
      $("err-p").textContent = errors[String(e)] || errors.install;
      show("error"); $("retry").focus();
    }
  }

  T.event.listen("step", (e) => setStep(e.payload.id, e.payload.version));
  T.event.listen("progress", ({ payload: p }) => {
    const pct = p.total ? Math.min(100, (p.received / p.total) * 100) : 0;
    $("fill").style.width = pct + "%";
    document.querySelector(".bar-track").setAttribute("aria-valuenow", String(Math.round(pct)));
    $("work-detail").textContent = `${ver ? "v" + ver + " · " : ""}${fmt(p.received)}${p.total ? " / " + fmt(p.total) : ""}`;
  });

  $("min").onclick = () => win.minimize();
  $("close").onclick = () => win.close();
  $("done-close").onclick = () => win.close();
  $("err-close").onclick = () => win.close();
  $("install").onclick = run;
  $("retry").onclick = run;
  $("open").onclick = () => invoke("launch", { path: exe }).catch(() => win.close());
  $("change").onclick = async () => {
    const picked = await T.dialog.open({ directory: true, defaultPath: dir });
    if (typeof picked === "string" && picked) { dir = picked.replace(/[\\/]+$/, ""); if (!/litoral/i.test(dir.split(/[\\/]/).pop())) dir += "\\Litoral Launcher"; renderPath(); }
  };

  invoke("info").then((i) => {
    defaultDir = dir = i.default_dir; installedExe = i.installed; renderPath();
    if (installedExe) $("install").textContent = t("Update", "Actualizar");
    $("install").focus();
  });
})();
