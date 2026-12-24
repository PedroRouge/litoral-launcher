/** `/v1/communities…` and `/v1/channels…`. Returns null for anything else. */
import type { AuthUser } from "../auth";
import * as chatFiles from "../chat/files";
import type { Env } from "../util";
import * as voice from "../voice/channels";
import * as manage from "./manage";
import * as messages from "./messages";

const COMMUNITY = /^\/v1\/communities\/(\d{1,15})(?:\/(accept|decline|invites|leave|mute|channels|voice)|\/members\/([A-Za-z0-9_]{3,16}))?$/;
const CHANNEL = /^\/v1\/channels\/(\d{1,15})(?:\/(messages|reactions|typing|files))?$/;

export function communityRoute(req: Request, env: Env, user: AuthUser, url: URL): Promise<Response> | null {
  const m = req.method;
  if (url.pathname === "/v1/communities" && m === "POST") return manage.create(req, env, user);

  const c = COMMUNITY.exec(url.pathname);
  if (c) {
    const id = Number(c[1]);
    const [, , action, member] = c;
    if (member) return m === "DELETE" ? manage.kick(env, user, id, member) : null;
    if (!action) {
      if (m === "GET") return manage.detail(env, user, id);
      if (m === "PATCH") return manage.rename(req, env, user, id);
      return m === "DELETE" ? manage.remove(env, user, id) : null;
    }
    if (action === "mute") return m === "PUT" ? manage.mute(req, env, user, id) : null;
    if (m !== "POST") return null;
    if (action === "invites") return manage.invite(req, env, user, id);
    if (action === "leave") return manage.leave(env, user, id);
    if (action === "channels") return manage.createChannel(req, env, user, id);
    if (action === "voice") return voice.create(req, env, user, id);
    return manage.respond(env, user, id, action === "accept");
  }

  const h = CHANNEL.exec(url.pathname);
  if (h) {
    const id = Number(h[1]);
    const action = h[2];
    if (!action) {
      if (m === "PATCH") return manage.renameChannel(req, env, user, id);
      return m === "DELETE" ? manage.removeChannel(env, user, id) : null;
    }
    if (action === "messages") {
      if (m === "GET") return messages.page(env, user, id, url);
      return m === "POST" ? messages.send(req, env, user, id) : null;
    }
    if (m !== "POST") return null;
    if (action === "reactions") return messages.react(req, env, user, id);
    if (action === "typing") return messages.typing(env, user, id);
    return chatFiles.uploadToChannel(req, env, user, id, url);
  }
  return null;
}
