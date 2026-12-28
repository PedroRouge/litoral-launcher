/** Stable backend codes in the player's language. Anything else keeps the server's own text. */

type Text = (detail: string, windows: boolean) => [en: string, es: string];

/** The WebView says which system the launcher runs on. */
const isWindows = (): boolean => typeof navigator !== "undefined" && /win/i.test(navigator.platform || "");

/** `distro=debian lib=x` -> `field(d, "lib")` = "x"; "" when it is not there. */
const field = (detail: string, key: string): string => new RegExp(`(?:^|\\s)${key}=(\\S+)`).exec(detail)?.[1] ?? "";

/** Command that installs the Vulkan loader and the drivers of Mesa, by family of distribution. */
export const VULKAN_COMMAND: Record<string, string> = {
  debian: "sudo apt install libvulkan1 mesa-vulkan-drivers",
  fedora: "sudo dnf install vulkan-loader mesa-vulkan-drivers",
  suse: "sudo zypper install libvulkan1 libvulkan_radeon libvulkan_intel",
  arch: "sudo pacman -S vulkan-icd-loader vulkan-radeon vulkan-intel",
};

/** Package that holds a library the client needs, by family: [debian, fedora, suse, arch]. */
const LIB_PACKAGE: Record<string, [string, string, string, string]> = {
  "libasound.so.2": ["libasound2", "alsa-lib", "libasound2", "alsa-lib"],
  "libxkbcommon.so.0": ["libxkbcommon0", "libxkbcommon", "libxkbcommon0", "libxkbcommon"],
  "libudev.so.1": ["libudev1", "systemd-libs", "libudev1", "systemd-libs"],
  "libdbus-1.so.3": ["libdbus-1-3", "dbus-libs", "libdbus-1-3", "dbus"],
  libX11: ["libx11-6 libxcursor1 libxi6 libxrandr2 libxkbcommon-x11-0", "libX11 libXcursor libXi libXrandr libxkbcommon-x11", "libX11-6 libXcursor1 libXi6 libXrandr2 libxkbcommon-x11-0", "libx11 libxcursor libxi libxrandr libxkbcommon-x11"],
};
const INSTALL: Record<string, [string, number]> = {
  debian: ["sudo apt install", 0],
  fedora: ["sudo dnf install", 1],
  suse: ["sudo zypper install", 2],
  arch: ["sudo pacman -S", 3],
};

/** `sudo apt install libasound2` for a library of the client on that distribution, or "" when it is not known. */
export function libraryCommand(lib: string, family: string): string {
  const pkg = LIB_PACKAGE[lib];
  const how = INSTALL[family];
  return pkg && how ? `${how[0]} ${pkg[how[1]]}` : "";
}

const COPY: Record<string, Text> = {
  experimental_build: () => [
    "There is no stable build for that version yet. Allow experimental builds to continue.",
    "Todavía no hay una versión estable para ese Minecraft. Permití las versiones experimentales para continuar.",
  ],
  downgrade_not_allowed: () => [
    "A world cannot go back to an older Minecraft version. Pick the same version or a newer one.",
    "Un mundo no puede volver a una versión anterior de Minecraft. Elegí la misma o una más nueva.",
  ],
  not_a_plugin: () => ["That file is not a plugin. Choose a Paper, Spigot or Bukkit .jar.", "Ese archivo no es un plugin. Elegí un .jar de Paper, Spigot o Bukkit."],
  invalid_time: () => ["Times go from 00:00 to 23:59.", "Las horas van de 00:00 a 23:59."],
  invalid_schedule: () => ["Check the schedule: a time, interval or limit is out of range.", "Revisá el horario: hay una hora, un intervalo o un límite fuera de rango."],
  fix_outdated: () => ["The problem changed since it was analyzed. Analyze again.", "El problema cambió desde que se analizó. Analizá de nuevo."],
  dependency_failed: (d) => [`The missing mod could not be downloaded. ${d}`, `No se pudo descargar el mod que faltaba. ${d}`],
  game_running: () => ["Close the game first.", "Primero cerrá el juego."],
  shared_unsupported_software: () => ["Paper and Purpur servers cannot be shared with friends yet.", "Los servidores Paper y Purpur todavía no se pueden compartir con amigos."],
  import_not_found: () => ["That folder or instance is no longer there. Search again.", "Esa carpeta o instancia ya no está. Volvé a buscar."],
  import_unreadable: (d) => {
    // The server detail repeats the advice in brackets; keep only the file.
    const file = d.replace(/^could not read\s+/i, "").replace(/\s*\(.*\)\s*$/, "").trim();
    return [
      `A file could not be read. Close the other launcher and the game, then try again.${file ? ` File: ${file}` : ""}`,
      `No se pudo leer un archivo. Cerrá el otro launcher y el juego, y probá de nuevo.${file ? ` Archivo: ${file}` : ""}`,
    ];
  },
  import_no_space: (d) => {
    const mb = /(\d+) MB/.exec(d)?.[1];
    return [
      `There is not enough disk space${mb ? `: ${mb} MB are needed` : ""}. Free some space and try again.`,
      `No hay espacio en disco${mb ? `: se necesitan ${mb} MB` : ""}. Liberá espacio y probá de nuevo.`,
    ];
  },
  import_unsupported: () => ["That instance uses a Minecraft version or mod loader this launcher does not support.", "Esa instancia usa una versión de Minecraft o un cargador que este launcher no admite."],
  import_unsafe: () => ["That folder belongs to this launcher. Pick the folder of another launcher.", "Esa carpeta es de este launcher. Elegí la carpeta de otro launcher."],
  import_too_big: () => ["That instance has too many files to import.", "Esa instancia tiene demasiados archivos para importar."],
  invite_invalid: () => ["That invitation does not exist, expired, was revoked or was already used.", "Esa invitación no existe, venció, se anuló o ya se usó."],
  inviter_friend_limit: () => ["The friends list of whoever invited you is full.", "La lista de amigos de quien te invitó está llena."],
  friend_limit: () => ["Your friends list is full.", "Tu lista de amigos está llena."],
  rust_needs_litoral_account: () => ["Rust instances require a Litoral account. Sign in with your Litoral account to play them.", "Las instancias Rust requieren una cuenta Litoral. Iniciá sesión con tu cuenta Litoral para jugarlas."],
  rust_instance_has_no_mods: () => ["Instances that use the Rust client have no mods, loaders, Java or memory settings.", "Las instancias con el cliente Rust no tienen mods, cargadores, Java ni ajustes de memoria."],
  rust_not_published: () => ["The Rust client is not published yet. It will be available in a future update.", "El cliente Rust todavía no está publicado. Va a estar disponible en una próxima actualización."],
  rust_unsupported_platform: () => ["The Rust client is not available for your system yet.", "El cliente Rust todavía no está disponible para tu sistema."],
  rust_hash_mismatch: () => ["The downloaded file is not the one expected, so it was discarded. Try again; if it keeps failing, check the Console.", "El archivo descargado no es el esperado y se descartó. Probá de nuevo; si sigue fallando, mirá la Consola."],
  rust_catalog_invalid: () => ["The Rust client list is not valid. Update the launcher and try again.", "La lista de clientes Rust no es válida. Actualizá el launcher y probá de nuevo."],
  rust_catalog_unreachable: () => ["The Rust client list could not be refreshed. Check your connection and try again.", "No se pudo actualizar la lista de clientes Rust. Revisá tu conexión y probá de nuevo."],
  rust_unknown_client: () => ["That Rust client does not exist. Pick one from the list.", "Ese cliente Rust no existe. Elegí uno de la lista."],
  rust_version_unavailable: () => ["The Rust client cannot play that Minecraft version.", "El cliente Rust no puede jugar esa versión de Minecraft."],
  rust_not_installed: () => ["The Rust client is not installed yet. Install it and try again.", "El cliente Rust todavía no está instalado. Instalalo y probá de nuevo."],
  rust_client_in_use: () => ["A game is running with this Rust client. Close it and try again.", "Hay un juego abierto con este cliente Rust. Cerralo y probá de nuevo."],
  rust_unsafe_path: () => ["The Rust client folder is not where it should be, so it was not touched. Tell us if it keeps happening.", "La carpeta del cliente Rust no está donde debería, así que no se tocó. Avisanos si sigue pasando."],
  rust_assets_download_failed: () => ["The game resources could not be downloaded. Check your connection and try again.", "No se pudieron descargar los recursos del juego. Revisá tu conexión y probá de nuevo."],
  rust_install_busy: () => ["The Rust client is already being installed.", "El cliente Rust ya se está instalando."],
  rust_zip_unsafe: () => ["The downloaded file has an unsafe layout and was discarded.", "El archivo descargado tiene una estructura insegura y se descartó."],
  rust_download_too_large: () => ["The download is bigger than expected and was stopped.", "La descarga es más grande de lo esperado y se detuvo."],
  rust_missing_binary: () => ["The Rust client program is missing. Reinstall it (an antivirus may have removed it).", "Falta el programa del cliente Rust. Reinstalalo (puede que un antivirus lo haya quitado)."],
  rust_spawn_failed: (d, win) =>
    field(d, "reason") === "noexec" || d.startsWith("reason=noexec")
      ? win ? ["The system will not let the Rust client run: the folder is mounted without permission to run programs (noexec) or the file lost its execute permission. Reinstall the client, or move the launcher data to another drive.", "El sistema no deja ejecutar el cliente Rust: la carpeta está montada sin permiso para ejecutar programas (noexec) o el archivo perdió el permiso de ejecución. Reinstalá el cliente, o mové los datos del launcher a otro disco."] : ["The system will not let the Rust client run: the folder is mounted without permission to run programs (noexec). Move the launcher data to a folder on a drive without noexec, or remount it with: sudo mount -o remount,exec <mount point>.", "El sistema no deja ejecutar el cliente Rust: la carpeta está montada sin permiso para ejecutar programas (noexec). Mové los datos del launcher a una carpeta de un disco sin noexec, o volvé a montarlo con: sudo mount -o remount,exec <punto de montaje>."]
      : ["The Rust client could not start.", "El cliente Rust no pudo iniciarse."],
  rust_auth_server_invalid: () => ["The account server of your Litoral account is not safe to use with the Rust client.", "El servidor de tu cuenta Litoral no es seguro para usar con el cliente Rust."],
  rust_account_invalid: () => ["Your Litoral session has an invalid value. Sign out and in again.", "Tu sesión Litoral tiene un valor inválido. Cerrá sesión y volvé a entrar."],
  rust_no_vulkan: (d) => {
    const cmd = VULKAN_COMMAND[field(d, "distro")];
    if (!cmd) return ["Your graphics card or its driver does not offer Vulkan, which the Rust client needs. Update the graphics driver and try again.", "Tu placa de video o su driver no ofrece Vulkan, que el cliente Rust necesita. Actualizá el driver de video y probá de nuevo."];
    return [
      `Vulkan is missing or not working, and the Rust client needs it. Install the loader and a driver: ${cmd} (NVIDIA: the proprietary driver of your distribution). Check it with: vulkaninfo --summary`,
      `Falta Vulkan o no funciona, y el cliente Rust lo necesita. Instalá el loader y un driver: ${cmd} (NVIDIA: el driver propietario de tu distribución). Comprobalo con: vulkaninfo --summary`,
    ];
  },
  rust_missing_library: (d, win) => {
    const lib = field(d, "lib");
    if (!lib) return win
      ? ["The Rust client could not load a library it needs. Reinstall the client, or install the Visual C++ runtime.", "El cliente Rust no pudo cargar una librería que necesita. Reinstalá el cliente, o instalá el runtime de Visual C++."]
      : ["The Rust client could not load a library it needs. Install the missing package with your distribution's package manager (see the help for the list of libraries).", "El cliente Rust no pudo cargar una librería que necesita. Instalá el paquete que falta con el gestor de paquetes de tu distribución (mirá la ayuda para la lista de librerías)."];
    const cmd = libraryCommand(lib, field(d, "distro"));
    return [
      `The Rust client needs the library ${lib} and your system does not have it.${cmd ? ` Install it: ${cmd}` : " Install the package that provides it."}`,
      `El cliente Rust necesita la librería ${lib} y tu sistema no la tiene.${cmd ? ` Instalala: ${cmd}` : " Instalá el paquete que la incluye."}`,
    ];
  },
  rust_glibc_too_old: () => [
    "Your Linux is too old for the Rust client, which needs glibc 2.35 or newer (Ubuntu 22.04, Debian 12 or Fedora 36 or newer have it). Update your distribution.",
    "Tu Linux es demasiado viejo para el cliente Rust, que necesita glibc 2.35 o más nueva (la tienen Ubuntu 22.04, Debian 12 o Fedora 36 en adelante). Actualizá tu distribución.",
  ],
  rust_no_display: () => ["There is no graphical session (neither X11 nor Wayland) to open the game window in. Start the launcher from your desktop, not from a text console or SSH.", "No hay una sesión gráfica (ni X11 ni Wayland) donde abrir la ventana del juego. Iniciá el launcher desde tu escritorio, no desde una consola de texto ni por SSH."],
  report_consent_required: () => ["Tick the box that says you agree to send the report.", "Marcá la casilla que dice que aceptás enviar el reporte."],
  report_draft_expired: () => ["The preview is too old. Open it again to review it.", "La vista previa venció. Abrila de nuevo para revisarla."],
  report_too_large: () => ["The report is too big. Untick a section or shorten the comment.", "El reporte es muy grande. Destildá alguna sección o acortá el comentario."],
  report_unsafe: () => ["We found something that looks like sensitive data, so nothing is sent. Copy the log and review it yourself.", "Detectamos algo que parece un dato sensible; no se envía. Copiá el registro y revisalo."],
  report_offline: () => ["No connection to the report server. Copy the log, save it to a file, or try again.", "Sin conexión con el servidor de reportes. Copiá el registro, guardalo en un archivo o reintentá."],
  report_rate_limited: (d) => {
    const secs = Number(field(d, "retry_after")) || 0;
    const mins = Math.ceil(secs / 60);
    return [
      `You already sent several reports. Try again ${mins > 0 ? `in about ${mins} min` : "later"}.`,
      `Ya enviaste varios reportes. Probá de nuevo ${mins > 0 ? `en unos ${mins} min` : "más tarde"}.`,
    ];
  },
  report_disabled: () => ["Reports are turned off right now.", "Los reportes están desactivados por ahora."],
  report_server_error: () => ["The report server had a problem. Try again later or copy the log.", "El servidor de reportes tuvo un problema. Probá más tarde o copiá el registro."],
  rust_early_exit: () => ["The Rust client closed right after starting. Open the Console to see why.", "El cliente Rust se cerró apenas arrancó. Abrí la Consola para ver el motivo."],
  rust_crashed: () => ["The Rust client stopped with an error. Open the Console to see why.", "El cliente Rust se detuvo con un error. Abrí la Consola para ver el motivo."],
  external_url_invalid: () => ["That link is not valid, so it was not opened.", "Ese enlace no es válido, así que no se abrió."],
  external_host_blocked: (d) => [`The launcher does not open links to ${d || "that site"} by itself. Copy the address and open it in your browser.`, `El launcher no abre solo enlaces a ${d || "ese sitio"}. Copiá la dirección y abrila en tu navegador.`],
  external_open_failed: () => ["Could not open your browser. Copy the address and open it by hand.", "No se pudo abrir el navegador. Copiá la dirección y abrila a mano."],
  java_not_found: () => ["Java executable not found", "No se encontró el ejecutable de Java"],
  external_cancelled: () => ["Cancelled.", "Cancelado."],
  java_invalid: () => ["That file is not a working Java. Pick the java or javaw from a JDK or JRE.", "Ese archivo no es un Java que funcione. Elegí el java o javaw de un JDK o JRE."],
  invite_limit: () => ["You already have 10 links waiting. Revoke one to create another.", "Ya tenés 10 links pendientes. Anulá uno para crear otro."],
};

/** `code: detail` or a bare `code` (some codes carry no message) -> its parts; null for any other text. */
export function splitCode(raw: string): { code: string; detail: string } | null {
  const m = /^([a-z][a-z0-9_]*)(?:: ([\s\S]*))?$/.exec(raw);
  return m ? { code: m[1]!, detail: m[2] ?? "" } : null;
}

export function codeText(code: string, detail: string, es: boolean, windows: boolean = isWindows()): string | null {
  const found = COPY[code];
  return found ? found(detail, windows)[es ? 1 : 0] : null;
}

/** The shell command that fixes a Rust exit on Linux (`sudo apt install ...`), or "" when there is none to offer. */
export function exitCommand(code: string | null | undefined, detail: string | null | undefined): string {
  const d = detail ?? "";
  if (code === "rust_no_vulkan") return VULKAN_COMMAND[field(d, "distro")] ?? "";
  if (code === "rust_missing_library") return libraryCommand(field(d, "lib"), field(d, "distro"));
  return "";
}
