/**
 * The relay used when two players cannot connect directly: LiveKit. The server only signs the pass
 * (a short HS256 JWT bound to one room and one player); no audio comes through here.
 */
import { ApiError, type Env, now } from "./util";

/** Only needed to connect: LiveKit renews the pass of whoever is already in. */
export const TOKEN_SECONDS = 120;

export const relayConfigured = (env: Env): boolean => !!(env.LIVEKIT_URL && env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET);

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const encode = (v: unknown) => base64url(new TextEncoder().encode(JSON.stringify(v)));

export interface Pass {
  url: string;
  token: string;
}

export async function pass(env: Env, room: string, identity: string): Promise<Pass> {
  if (!relayConfigured(env)) throw new ApiError(503, "relay_unavailable", "The relay is not set up.");
  const video = { room, roomJoin: true, canPublish: true, canPublishSources: ["microphone"], canSubscribe: true, canPublishData: true };
  return { url: env.LIVEKIT_URL!, token: await sign(env, identity, video) };
}

async function sign(env: Env, identity: string, video: Record<string, unknown>): Promise<string> {
  const t = now();
  const claims = {
    iss: env.LIVEKIT_API_KEY,
    sub: identity,
    name: identity,
    nbf: t - 10,
    exp: t + TOKEN_SECONDS,
    video,
  };
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.LIVEKIT_API_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return `${body}.${base64url(new Uint8Array(mac))}`;
}

export const callRoom = (id: number, createdAt: number) => `call-${id}-${createdAt}`;
export const voiceRoom = (channel: number, epoch: number) => `voice-${channel}-${epoch}`;

/**
 * Disconnects someone from a relay room, so that leaving (or being put out) really stops them hearing it.
 * Best effort: most of the time their launcher already left and LiveKit answers that they are not there.
 */
export async function evict(env: Env, room: string, identity: string): Promise<void> {
  if (!relayConfigured(env)) return;
  try {
    const token = await sign(env, identity, { room, roomAdmin: true });
    const res = await fetch(`${env.LIVEKIT_URL!.replace(/^ws/, "http").replace(/\/$/, "")}/twirp/livekit.RoomService/RemoveParticipant`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ room, identity }),
      signal: AbortSignal.timeout(3_000),
    });
    await res.body?.cancel();
    if (!res.ok && res.status !== 404) console.warn(`relay eviction answered ${res.status}`);
  } catch (e) {
    console.warn("relay eviction failed", e);
  }
}
