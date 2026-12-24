import { tx } from "./language";
import type { Language } from "./language";

/** What to tell the player for each error; anything unknown keeps the server's own words. */
export function chatError(language: Language, code: string | null, fallback: string): string {
  const t = (en: string, es: string) => tx(language, en, es);
  switch (code) {
    case "files_unavailable": return t("Sending files is not available yet.", "Enviar archivos todavía no está disponible.");
    case "too_large": return t("Files can be up to 10 MB.", "Los archivos pueden pesar hasta 10 MB.");
    case "empty_file": return t("That file is empty.", "Ese archivo está vacío.");
    case "bad_type": return t("That kind of file cannot be sent. Images, audio, PDF, ZIP, TXT, LOG and JSON work.", "Ese tipo de archivo no se puede enviar. Se pueden imágenes, audio, PDF, ZIP, TXT, LOG y JSON.");
    case "quota_exceeded": return t("Your file space is full. Old files free up after 30 days.", "Se llenó tu espacio de archivos. Los viejos se liberan a los 30 días.");
    case "storage_full": return t("The file space is full. Try again another day.", "El espacio de archivos está lleno. Probá otro día.");
    case "storage_failed": return t("The file service did not answer. Try again in a moment.", "El servicio de archivos no respondió. Probá en un momento.");
    case "channel_gone": return t("You are no longer a member of this channel, or it was deleted.", "Ya no sos miembro de este canal o se borró.");
    case "file_gone": return t("That file is no longer available.", "Ese archivo ya no está disponible.");
    case "not_friends": return t("You are no longer friends, and only friends can be messaged.", "Ya no son amigos y solo podés escribirles a tus amigos.");
    case "reaction_limit": return t("That message already has all your reactions.", "Ya usaste todas tus reacciones en ese mensaje.");
    case "auth_rate_limited": return t("Too fast. Wait a moment and try again.", "Muy rápido. Esperá un momento y probá de nuevo.");
    case "auth_session_expired": return t("Your session expired. Sign out and sign in again.", "Tu sesión venció. Cerrá sesión y volvé a entrar.");
    case "auth_server": return t("No connection to the server. Check your internet.", "Sin conexión con el servidor. Revisá tu internet.");
    case "mic_denied": return t("Allow the microphone to record audio.", "Permití el micrófono para grabar audio.");
    case "mic_missing": return t("No microphone was found.", "No se encontró ningún micrófono.");
    default: return fallback;
  }
}
