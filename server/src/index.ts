import { authenticate, changePassword, deleteAccount, login, logout, register } from "./auth";
import * as friends from "./friends";
import { ApiError, type Env, json } from "./util";

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const { pathname } = url;
  const m = req.method;

  if (pathname === "/v1/health" && m === "GET") return json({ ok: true });
  if (pathname === "/v1/register" && m === "POST") return register(req, env);
  if (pathname === "/v1/login" && m === "POST") return login(req, env);
  if (pathname === "/v1/logout" && m === "POST") return logout(req, env);

  if (!pathname.startsWith("/v1/")) throw new ApiError(404, "not_found", "Not found.");
  const user = await authenticate(req, env);

  if (pathname === "/v1/me" && m === "GET") return json({ user });
  if (pathname === "/v1/me/password" && m === "POST") return changePassword(req, env, user);
  if (pathname === "/v1/me" && m === "DELETE") return deleteAccount(req, env, user);
  if (pathname === "/v1/presence" && m === "PUT") return friends.setPresence(req, env, user);
  if (pathname === "/v1/friends" && m === "GET") return friends.list(env, user);
  if (pathname === "/v1/friends/requests" && m === "POST") return friends.request(req, env, user);

  let r = /^\/v1\/friends\/requests\/(\d+)\/(accept|decline)$/.exec(pathname);
  if (r && m === "POST") return friends.respond(env, user, Number(r[1]), r[2] === "accept");
  r = /^\/v1\/friends\/([A-Za-z0-9_]{3,16})$/.exec(pathname);
  if (r && m === "DELETE") return friends.remove(env, user, r[1]!);

  throw new ApiError(404, "not_found", "Not found.");
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (e) {
      if (e instanceof ApiError) return json({ error: { code: e.code, message: e.message } }, e.status);
      console.error(e);
      return json({ error: { code: "internal", message: "Something went wrong." } }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
