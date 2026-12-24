/** Stable backend codes in the player's language. Anything else keeps the server's own text. */

type Text = (detail: string) => [en: string, es: string];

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
  invite_limit: () => ["You already have 10 links waiting. Revoke one to create another.", "Ya tenés 10 links pendientes. Anulá uno para crear otro."],
};

export function codeText(code: string, detail: string, es: boolean): string | null {
  const found = COPY[code];
  return found ? found(detail)[es ? 1 : 0] : null;
}
