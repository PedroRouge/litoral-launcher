/** `/v1/voice/…`. Returns null for anything else. */
import type { AuthUser } from "../auth";
import type { Env } from "../util";
import * as channels from "./channels";
import * as rooms from "./rooms";

const VOICE = /^\/v1\/voice\/(\d{1,15})(?:\/(join|leave|signal|escalate|token))?$/;

export function voiceRoute(req: Request, env: Env, user: AuthUser, url: URL): Promise<Response> | null {
  const v = VOICE.exec(url.pathname);
  if (!v) return null;
  const id = Number(v[1]);
  const action = v[2];
  const m = req.method;
  if (!action) {
    if (m === "GET") return rooms.poll(env, user, id, url);
    if (m === "PATCH") return channels.rename(req, env, user, id);
    return m === "DELETE" ? channels.remove(env, user, id) : null;
  }
  if (m !== "POST") return null;
  if (action === "join") return rooms.join(req, env, user, id);
  if (action === "leave") return rooms.leave(env, user, id);
  if (action === "signal") return rooms.signal(req, env, user, id);
  return action === "escalate" ? rooms.escalate(env, user, id) : rooms.token(env, user, id);
}
