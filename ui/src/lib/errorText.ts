/** Stable backend codes in the player's language. Anything else keeps the server's own text. */

type Text = (detail: string) => [en: string, es: string];

/** A backend detail as a trailing parenthesis, without doubled or lowercase sentences: "" when there is none. */
const paren = (d: string): string => {
  const t = d.trim().replace(/[.\s]+$/, "");
  return t ? ` (${t})` : "";
};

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
  rust_version_unavailable: (d) => [`The Rust client cannot play that Minecraft version${paren(d)}.`, `El cliente Rust no puede jugar esa versión de Minecraft${paren(d)}.`],
  rust_not_installed: () => ["The Rust client is not installed yet. Install it and try again.", "El cliente Rust todavía no está instalado. Instalalo y probá de nuevo."],
  rust_client_in_use: () => ["A game is running with this Rust client. Close it and try again.", "Hay un juego abierto con este cliente Rust. Cerralo y probá de nuevo."],
  rust_unsafe_path: () => ["The Rust client folder is not where it should be, so it was not touched. Tell us if it keeps happening.", "La carpeta del cliente Rust no está donde debería, así que no se tocó. Avisanos si sigue pasando."],
  rust_assets_download_failed: () => ["The game resources could not be downloaded. Check your connection and try again.", "No se pudieron descargar los recursos del juego. Revisá tu conexión y probá de nuevo."],
  rust_install_busy: () => ["The Rust client is already being installed.", "El cliente Rust ya se está instalando."],
  rust_zip_unsafe: () => ["The downloaded file has an unsafe layout and was discarded.", "El archivo descargado tiene una estructura insegura y se descartó."],
  rust_download_too_large: () => ["The download is bigger than expected and was stopped.", "La descarga es más grande de lo esperado y se detuvo."],
  rust_missing_binary: () => ["The Rust client program is missing. Reinstall it (an antivirus may have removed it).", "Falta el programa del cliente Rust. Reinstalalo (puede que un antivirus lo haya quitado)."],
  rust_spawn_failed: (d) => [`The Rust client could not start${paren(d)}.`, `El cliente Rust no pudo iniciarse${paren(d)}.`],
  rust_auth_server_invalid: () => ["The account server of your Litoral account is not safe to use with the Rust client.", "El servidor de tu cuenta Litoral no es seguro para usar con el cliente Rust."],
  rust_account_invalid: (d) => [`Your Litoral session has an invalid value${paren(d)}. Sign out and in again.`, `Tu sesión Litoral tiene un valor inválido${paren(d)}. Cerrá sesión y volvé a entrar.`],
  rust_no_vulkan: () => ["Your graphics card or its driver does not offer Vulkan, which the Rust client needs. Update the graphics driver and try again.", "Tu placa de video o su driver no ofrece Vulkan, que el cliente Rust necesita. Actualizá el driver de video y probá de nuevo."],
  rust_missing_library: () => ["The Rust client could not load a library it needs. Reinstall the client, or install the Visual C++ runtime.", "El cliente Rust no pudo cargar una librería que necesita. Reinstalá el cliente, o instalá el runtime de Visual C++."],
  rust_early_exit: () => ["The Rust client closed right after starting. Open the Console to see why.", "El cliente Rust se cerró apenas arrancó. Abrí la Consola para ver el motivo."],
  rust_crashed: () => ["The Rust client stopped with an error. Open the Console to see why.", "El cliente Rust se detuvo con un error. Abrí la Consola para ver el motivo."],
  invite_limit: () => ["You already have 10 links waiting. Revoke one to create another.", "Ya tenés 10 links pendientes. Anulá uno para crear otro."],
};

export function codeText(code: string, detail: string, es: boolean): string | null {
  const found = COPY[code];
  return found ? found(detail)[es ? 1 : 0] : null;
}
