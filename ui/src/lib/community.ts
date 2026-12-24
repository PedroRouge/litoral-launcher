/** Community rules with no React in them (tested with `npm test`). The server enforces its own; these only guide the screen. */
import type { CommunityDetail, CommunityInvite, CommunitySummary } from "./types";

export const MAX_COMMUNITY_NAME = 32;
export const MAX_CHANNEL_NAME = 24;

/** What the server will call a channel: lower case, dashes, no `#`. */
export const channelSlug = (typed: string): string => typed.trim().toLowerCase().replace(/^#+/, "").replace(/\s+/g, "-");

export const isChannelName = (typed: string): boolean => {
  const slug = channelSlug(typed);
  return slug.length <= MAX_CHANNEL_NAME && /^[\p{Ll}\p{N}_-]+$/u.test(slug);
};

/**
 * Turns "active for N seconds" into a start time, once, when the answer arrives: reading it again later
 * (from the cache, or after a local change) must not move the clock. Rounding and travel time wobble by a
 * couple of seconds between answers, so a start that close to the one on screen keeps that one.
 */
export function stampVoice(detail: CommunityDetail, now: number, before: CommunityDetail | null): CommunityDetail {
  const voice = detail.voice?.map((v) => {
    if (v.seconds == null) return v;
    const fresh = now - v.seconds * 1000;
    const shown = before?.voice?.find((o) => o.id === v.id)?.since;
    return { ...v, since: shown !== undefined && Math.abs(shown - fresh) < 3000 ? shown : fresh };
  });
  return voice ? { ...detail, voice } : detail;
}

/** Invitations plus unread messages of the communities that are not silenced. */
export const communityBadge = (communities: CommunitySummary[], invites: CommunityInvite[]): number =>
  invites.length + communities.reduce((n, c) => n + (c.muted ? 0 : c.unread), 0);

/** The wanted community if it is still mine, else the first one. */
export const pickCommunity = (communities: CommunitySummary[], wanted: number | null): number | null =>
  communities.find((c) => c.id === wanted)?.id ?? communities[0]?.id ?? null;

export const pickChannel = (detail: CommunityDetail, wanted: number | null): number | null =>
  detail.channels.find((c) => c.id === wanted)?.id ?? detail.channels[0]?.id ?? null;

/** Online first, then offline, then the unanswered invitations; by name inside each. */
export function sortMembers<T extends { username: string; online: boolean; invited: boolean }>(members: T[]): T[] {
  const rank = (m: T) => (m.invited ? 2 : m.online ? 0 : 1);
  return [...members].sort((a, b) => rank(a) - rank(b) || a.username.localeCompare(b.username));
}
