/** Errors of shared servers in the player's language. */
import { toAppError } from "./ipc";
import { tx } from "./language";
import type { Language } from "./language";

const COPY: Record<string, [string, string]> = {
  locked: ["A friend has this server running right now. Only one PC can run it at a time.", "Tu amigo tiene el servidor encendido ahora. Solo una PC puede tenerlo encendido a la vez."],
  storage_full: ["There is no room in the shared space. Ask your friends to download what is waiting, or try in a few days.", "No hay lugar en el espacio compartido. Pedile a tus amigos que bajen lo pendiente o probá en unos días."],
  monthly_limit: ["This month's download allowance for shared servers is used up.", "Se agotó el cupo de descargas de este mes para servidores compartidos."],
  shared_too_big: ["This server is over the 300 MB compressed limit. Delete unused dimensions or files and try again.", "El servidor supera el límite de 300 MB comprimidos. Borrá dimensiones o archivos que no uses y probá de nuevo."],
  world_too_big: ["This server is over the 300 MB compressed limit.", "El servidor supera el límite de 300 MB comprimidos."],
  shared_expired: ["The files of the latest version are no longer online. Ask your friend to open this server and press Send changes.", "Los archivos de la última versión ya no están en línea. Pedile a tu amigo que abra este servidor y toque Enviar cambios."],
  shared_gone: ["You no longer have access to this shared server. Your local copy is still here.", "Ya no tenés acceso a este servidor compartido. Tu copia local sigue acá."],
  shared_conflict: ["Your friend published a newer version while this PC had changes that were never sent.", "Tu amigo publicó una versión más nueva mientras esta PC tenía cambios sin enviar."],
  mods_unchecked: ["The mods could not be checked with CurseForge, so nothing was uploaded. Try again later.", "No se pudieron verificar los mods con CurseForge, así que no se subió nada. Probá más tarde."],
  files_unavailable: ["Sharing servers is not available yet.", "Compartir servidores todavía no está disponible."],
  version_changed: ["A newer version appeared. Try again.", "Apareció una versión más nueva. Probá de nuevo."],
  lock_lost: ["Someone else took over this server.", "Otra persona tomó el turno de este servidor."],
  not_friends: ["You can only share with your friends.", "Solo podés compartir con tus amigos."],
  too_many: ["You reached the limit of shared servers or people.", "Llegaste al límite de servidores compartidos o de personas."],
};

/** `detail` of `shared_new_jars` is "who: jars"; who can be empty. */
export function newJarsText(language: Language, detail: string): string {
  const at = detail.indexOf(": ");
  const by = detail.slice(0, Math.max(at, 0)) || tx(language, "A friend", "Un amigo");
  return `${by} ${tx(language, "added", "agregó")}: ${detail.slice(at < 0 ? 0 : at + 2)}`;
}

export function sharedError(language: Language, error: unknown): { code: string | null; message: string } {
  const e = toAppError(error);
  const copy = e.code ? COPY[e.code] : undefined;
  if (e.code === "shared_new_jars") {
    return { code: e.code, message: `${newJarsText(language, e.message)}. ${tx(language, "Press Start to review them.", "Tocá Iniciar para revisarlos.")}` };
  }
  return { code: e.code, message: copy ? tx(language, ...copy) : e.message };
}
