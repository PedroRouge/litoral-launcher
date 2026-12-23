import type { CrashCause, CrashFinding, TargetKind } from "./types";

type Pair = [en: string, es: string];

/** What happened and what to do, for each cause the rules recognize. */
export function crashText(f: CrashFinding, kind: TargetKind): { title: Pair; todo: Pair } {
  const server = kind === "server";
  const java = f.javaNeeded;
  const table: Record<CrashCause, { title: Pair; todo: Pair }> = {
    eula: {
      title: ["The Minecraft EULA is not accepted", "Falta aceptar el EULA de Minecraft"],
      todo: ["Open eula.txt in the server folder and set eula=true, or create the server again and accept it.", "Abrí eula.txt en la carpeta del servidor y poné eula=true, o creá el servidor de nuevo y aceptalo."],
    },
    port_in_use: {
      title: ["The port is already in use", "El puerto ya está ocupado"],
      todo: ["Another server or a leftover Java process is using it. Stop it (or restart the PC) and start again.", "Lo está usando otro servidor o un proceso de Java que quedó abierto. Cerralo (o reiniciá la PC) e iniciá de nuevo."],
    },
    wrong_java: {
      title: java ? [`Wrong Java version: it needs Java ${java}`, `Java equivocado: necesita Java ${java}`] : ["Wrong Java version or Java option", "Versión u opción de Java equivocada"],
      todo: server
        ? ["A mod needs another Java than this Minecraft version uses. Update or remove that mod.", "Un mod necesita otro Java que el de esta versión de Minecraft. Actualizá o quitá ese mod."]
        : ["In Settings, leave the Java path empty so the launcher picks the right one, and check your custom flags.", "En Ajustes, dejá vacía la ruta de Java para que el launcher elija la correcta y revisá tus opciones de Java."],
    },
    memory_too_high: {
      title: ["The PC could not give it that much memory", "La PC no pudo darle tanta memoria"],
      todo: ["Lower the memory and close other programs before starting.", "Bajá la memoria y cerrá otros programas antes de iniciar."],
    },
    out_of_memory: {
      title: ["It ran out of memory", "Se quedó sin memoria"],
      todo: ["Give it more memory. If it already has the recommended amount, lower the view distance or remove heavy mods.", "Dale más memoria. Si ya tiene la recomendada, bajá la distancia de renderizado o quitá mods pesados."],
    },
    duplicate_mods: {
      title: ["The same mod is installed twice", "Hay un mod instalado dos veces"],
      todo: ["Keep only one version of the mod.", "Dejá una sola versión del mod."],
    },
    client_only_on_server: {
      title: ["A client-only mod is on the server", "Hay un mod solo de cliente en el servidor"],
      todo: ["Remove it from the server's mods folder. Syncing from the instance leaves out known client-only mods.", "Quitalo de la carpeta mods del servidor. Sincronizar desde la instancia deja afuera los mods solo de cliente conocidos."],
    },
    missing_dependency: {
      title: ["A required mod is missing", "Falta un mod requerido"],
      todo: server
        ? ["Install it in the source instance and sync the server.", "Instalalo en la instancia de origen y sincronizá el servidor."]
        : ["Install the missing mod for this Minecraft version and loader.", "Instalá el mod que falta para esta versión de Minecraft y loader."],
    },
    incompatible_mods: {
      title: ["Mods that do not work together", "Mods incompatibles entre sí"],
      todo: ["Update the mods named below, or remove the last one you added.", "Actualizá los mods indicados o quitá el último que agregaste."],
    },
    missing_channel: {
      title: ["Client and server do not have the same mods", "El cliente y el servidor no tienen los mismos mods"],
      todo: server
        ? ["Sync the server with the instance your friends play, same versions.", "Sincronizá el servidor con la instancia que usan tus amigos, con las mismas versiones."]
        : ["Install the same mods and versions the server has.", "Instalá los mismos mods y versiones que tiene el servidor."],
    },
    graphics_driver: {
      title: ["Graphics driver problem", "Problema con el driver de video"],
      todo: ["Update your graphics driver from NVIDIA, AMD or Intel. On a laptop, run Java on the dedicated card.", "Actualizá el driver de video desde NVIDIA, AMD o Intel. En una notebook, ejecutá Java con la placa dedicada."],
    },
    corrupt_file: {
      title: ["A file is damaged", "Hay un archivo dañado"],
      todo: ["Delete or reinstall the file named below. A damaged config is created again on the next start.", "Borrá o reinstalá el archivo indicado. Una config dañada se crea de nuevo en el próximo inicio."],
    },
  };
  return table[f.cause];
}
