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
  const t = now();
  const claims = {
    iss: env.LIVEKIT_API_KEY,
    sub: identity,
    name: identity,
    nbf: t - 10,
    exp: t + TOKEN_SECONDS,
    video: { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true },
  };
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.LIVEKIT_API_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return { url: env.LIVEKIT_URL!, token: `${body}.${base64url(new Uint8Array(mac))}` };
}
