import type { AuthUser } from "./auth";
import { ApiError, type Env, json, now, rateLimit } from "./util";

/** A ticket is valid this long; the relay only checks it when a tunnel is opened. */
const TICKET_TTL = 120;

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Short-lived ticket for the Litoral relay (the public server that carries friends' connections to a world on the
 * host's PC). The account token never travels to the relay: the relay only knows the shared secret RELAY_SECRET and
 * checks `v1.<user id>.<expires>.<hmac>` offline. Without RELAY_SECRET and RELAY_ADDR (host:port of the relay's
 * control port) the feature is simply off and the launcher falls back to another tunnel.
 */
export async function ticket(env: Env, user: AuthUser): Promise<Response> {
  if (!env.RELAY_SECRET || !env.RELAY_ADDR) throw new ApiError(503, "relay_unavailable", "The Litoral relay is not set up on this server.");
  await rateLimit(env, `relay:${user.id}`, 30, 600);
  const exp = now() + TICKET_TTL;
  const body = `v1.${user.id}.${exp}`;
  return json({ ticket: `${body}.${await hmacHex(env.RELAY_SECRET, body)}`, relay: env.RELAY_ADDR, expiresAt: exp });
}
