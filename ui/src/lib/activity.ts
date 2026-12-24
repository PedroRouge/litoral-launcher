/**
 * What a friend is doing, in the viewer's language. Every launcher (old ones too) sends a running game
 * as `Jugando <instance>`, so that prefix is the wire format and only its display is translated.
 */
import type { Language } from "./language";

const PLAYING = "Jugando ";

export function activityText(activity: string, language: Language): string {
  if (language === "es" || !activity.startsWith(PLAYING)) return activity;
  return `Playing ${activity.slice(PLAYING.length)}`;
}
