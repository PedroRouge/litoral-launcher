import { formatGb } from "./format";
import type { FixAction, TargetKind } from "./types";

type Pair = [en: string, es: string];

/** The button's short name and what it will do, in full, before it is done. */
export function fixText(a: FixAction, kind: TargetKind, linked: boolean): { title: Pair; detail: Pair } {
  const server = kind === "server";
  switch (a.kind) {
    case "set_memory":
      return {
        title: [`Set memory to ${formatGb(a.ramMb, "en")}`, `Poner ${formatGb(a.ramMb, "es")} de memoria`],
        detail: [`It has ${formatGb(a.currentMb, "en")} now.`, `Ahora tiene ${formatGb(a.currentMb, "es")}.`],
      };
    case "use_automatic_java":
      return { title: ["Use automatic Java", "Usar Java automático"], detail: ["The Java chosen by hand is dropped and the launcher picks the right one.", "Se descarta el Java elegido a mano y el launcher usa el correcto."] };
    case "use_java":
      return { title: [`Use Java ${a.major}`, `Usar Java ${a.major}`], detail: ["It is downloaded from Mojang if this PC does not have it.", "Si esta PC no lo tiene, se descarga de Mojang."] };
    case "reset_jvm_args":
      return { title: ["Remove the extra Java options", "Quitar las opciones extra de Java"], detail: [`These are removed: ${a.previous}`, `Se quitan: ${a.previous}`] };
    case "install_dependency": {
      const extra: Pair = server && linked
        ? [" It is also added to the instance this server follows.", " También se agrega a la instancia que sigue este servidor."]
        : ["", ""];
      return {
        title: [`Install ${a.title}`, `Instalar ${a.title}`],
        detail: [`${a.title} ${a.version} is downloaded from Modrinth, with what it requires.${extra[0]}`, `Se descarga ${a.title} ${a.version} de Modrinth, con lo que necesita.${extra[1]}`],
      };
    }
    case "enable_mod":
      return { title: ["Turn the mod on", "Activar el mod"], detail: [`${a.file} is already there, turned off. It is turned on again.`, `${a.file} ya está, pero apagado. Se vuelve a activar.`] };
    case "disable_mods":
      return {
        title: a.files.length === 1 ? ["Turn off the mod", "Apagar el mod"] : [`Turn off ${a.files.length} mods`, `Apagar ${a.files.length} mods`],
        detail: [`Renamed to .disabled, not deleted: ${a.files.join(", ")}`, `Se renombran a .disabled, no se borran: ${a.files.join(", ")}`],
      };
    case "reset_config":
      return { title: ["Reset the damaged config", "Restablecer la configuración dañada"], detail: [`${a.file} is set aside and the mod writes a new one.`, `Se aparta ${a.file} y el mod genera una nueva.`] };
    case "change_port":
      return { title: [`Use port ${a.to}`, `Usar el puerto ${a.to}`], detail: [`The server moves from port ${a.from} to ${a.to}. Friends need the new address.`, `El servidor pasa del puerto ${a.from} al ${a.to}. Tus amigos necesitan la dirección nueva.`] };
    case "restore_eula":
      return { title: ["Restore the EULA acceptance", "Restaurar la aceptación del EULA"], detail: ["eula.txt is written again, as you accepted it when creating the server.", "Se vuelve a escribir eula.txt, como lo aceptaste al crear el servidor."] };
  }
}
