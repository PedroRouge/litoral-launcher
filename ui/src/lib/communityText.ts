import { chatError } from "./chatText";
import { tx } from "./language";
import type { Language } from "./language";

/** What to tell the player for each community error; anything else is read as a chat error. */
export function communityError(language: Language, code: string | null, fallback: string): string {
  const t = (en: string, es: string) => tx(language, en, es);
  switch (code) {
    case "bad_name": return t("That name does not work. Use letters and numbers.", "Ese nombre no sirve. Usá letras y números.");
    case "name_taken": return t("There is already a channel with that name.", "Ya hay un canal con ese nombre.");
    case "owned_limit": return t("You can own up to 5 communities.", "Podés tener hasta 5 comunidades propias.");
    case "joined_limit": return t("You can be in up to 20 communities.", "Podés estar en hasta 20 comunidades.");
    case "voice_limit": return t("A community holds up to 10 voice channels.", "Una comunidad admite hasta 10 canales de voz.");
    case "channel_limit": return t("A community holds up to 20 channels.", "Una comunidad admite hasta 20 canales.");
    case "community_full": return t("This community is full (50 players).", "Esta comunidad está llena (50 jugadores).");
    case "last_channel": return t("A community keeps at least one channel.", "La comunidad tiene que tener al menos un canal.");
    case "already_member": return t("That player is already in.", "Ese jugador ya está adentro.");
    case "already_invited": return t("That player already has an invitation.", "Ese jugador ya tiene una invitación.");
    case "invite_limit": return t("That player has too many pending invitations.", "Ese jugador tiene demasiadas invitaciones sin responder.");
    case "not_friends": return t("You can only invite your friends.", "Solo podés invitar a tus amigos.");
    case "not_owner": return t("Only the owner can do that.", "Solo el dueño puede hacer eso.");
    case "not_member": return t("That player is not in the community anymore.", "Ese jugador ya no está en la comunidad.");
    case "not_found": return t("That community is not available anymore.", "Esa comunidad ya no está disponible.");
    default: return chatError(language, code, fallback);
  }
}
