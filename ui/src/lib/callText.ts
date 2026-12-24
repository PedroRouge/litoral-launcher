/** What the call screens say. */
import type { FailReason } from "./call";
import type { CallNotice, PeerView } from "./callEngine";
import { tx } from "./language";

type Language = "en" | "es";

export function noticeText(language: Language, n: CallNotice): string {
  const t = (en: string, es: string) => tx(language, en, es);
  if (n.kind === "unanswered") return t("Nobody answered.", "No contestaron.");
  if (n.kind === "ended") return t("The call ended.", "La llamada terminó.");
  const known: Record<string, [string, string]> = {
    offline: ["That friend is not online.", "Ese amigo no está conectado."],
    busy: ["That friend is in another call.", "Ese amigo está en otra llamada."],
    call_full: ["Calls hold up to 4 people.", "Las llamadas admiten hasta 4 personas."],
    not_all_friends: ["That friend is not friends with everyone in the call.", "Ese amigo no es amigo de todos los que están en la llamada."],
    not_friends: ["You can only call your friends.", "Solo podés llamar a tus amigos."],
    update_required: ["This one uses the relay server. Update Litoral Launcher to join it.", "Usa el servidor de retransmisión. Actualizá Litoral Launcher para entrar."],
    room_full: ["That voice channel is full.", "Ese canal de voz está lleno."],
    channel_gone: ["That voice channel is not available.", "Ese canal de voz ya no está disponible."],
    answer_first: ["Answer or decline the incoming call first.", "Atendé o rechazá primero la llamada entrante."],
    call_ended: ["That call already ended.", "Esa llamada ya terminó."],
    mic_denied: ["The launcher may not use the microphone. Allow it in Windows Settings, under Privacy, Microphone.", "El launcher no tiene permiso para usar el micrófono. Permitilo en Configuración de Windows, Privacidad, Micrófono."],
    mic_missing: ["No working microphone was found. Plug one in or close the program that is using it.", "No se encontró un micrófono que funcione. Conectá uno o cerrá el programa que lo está usando."],
    auth_rate_limited: ["Too many attempts. Wait a minute.", "Demasiados intentos. Esperá un minuto."],
    auth_session_expired: ["Your session expired. Sign in again.", "Tu sesión venció. Volvé a entrar."],
    auth_server: ["The server could not be reached. Check your connection.", "No se pudo llegar al servidor. Revisá tu conexión."],
  };
  const text = known[n.code];
  return text ? t(text[0], text[1]) : t(`The call failed: ${n.message}`, `La llamada falló: ${n.message}`);
}

/** The same notices for a voice channel, where "the call ended" means I am no longer in it. */
export function roomNoticeText(language: Language, n: CallNotice): string {
  return n.kind === "error" ? noticeText(language, n) : tx(language, "You are no longer in the voice channel.", "Ya no estás en el canal de voz.");
}

export function failText(language: Language, name: string, reason: FailReason): string {
  if (reason === "outdated") return tx(language, `Could not connect to ${name} directly. To use the relay server, everyone has to update Litoral Launcher.`, `No se pudo conectar directo con ${name}. Para usar el servidor de retransmisión, todos tienen que actualizar Litoral Launcher.`);
  if (reason === "relay") return tx(language, `Could not connect to ${name}, not even through the relay server. Check your connection, firewall or VPN.`, `No se pudo conectar con ${name}, ni siquiera por el servidor de retransmisión. Revisá tu conexión, firewall o VPN.`);
  return reason === "nat"
    ? tx(language, `Could not connect to ${name} directly: one of the two networks blocks direct connections (strict NAT) and there is no relay server right now. Try another network or turn off the VPN.`, `No se pudo conectar directo con ${name}: una de las dos redes bloquea las conexiones directas (NAT estricto) y ahora no hay servidor de retransmisión. Probá otra red o apagá la VPN.`)
    : tx(language, `Could not connect to ${name}: your network blocks the connection test (UDP). Check the firewall or VPN.`, `No se pudo conectar con ${name}: tu red bloquea la prueba de conexión (UDP). Revisá el firewall o la VPN.`);
}

export function peerStatus(language: Language, m: PeerView): string {
  const t = (en: string, es: string) => tx(language, en, es);
  if (m.state === "ringing") return t("Ringing…", "Llamando…");
  if (m.state === "connecting") return t("Connecting…", "Conectando…");
  if (m.state === "failed") return t("No connection", "Sin conexión");
  if (m.deafened) return t("Deafened", "Ensordecido");
  return m.muted ? t("Muted", "Silenciado") : t("Connected", "Conectado");
}
