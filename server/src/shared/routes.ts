import type { AuthUser } from "../auth";
import type { Env } from "../util";
import * as lease from "./lease";
import * as manage from "./manage";
import * as sync from "./sync";

const ID = "([0-9a-f]{8}-[0-9a-f-]{27})";

export function sharedRoute(req: Request, env: Env, user: AuthUser, pathname: string): Promise<Response> | null {
  const m = req.method;
  if (pathname === "/v1/shared") return m === "GET" ? manage.list(env, user) : m === "POST" ? manage.create(req, env, user) : null;
  const r = new RegExp(`^/v1/shared/${ID}(?:/(lock|manifest|have|plan|commit|members|chunks)(?:/([A-Za-z0-9_]{3,64}))?)?$`).exec(pathname);
  if (!r) return null;
  const [, id, what, arg] = r as unknown as [string, string, string | undefined, string | undefined];
  if (!what) return m === "DELETE" ? manage.destroy(env, user, id) : null;
  if (what === "chunks") {
    if (!arg || !/^[0-9a-f]{64}$/.test(arg)) return null;
    return m === "PUT" ? sync.putChunk(req, env, user, id, arg) : m === "GET" ? sync.getChunk(env, user, id, arg) : null;
  }
  if (what === "members") {
    if (!arg) return m === "POST" ? manage.addMember(req, env, user, id) : null;
    return m === "DELETE" ? manage.removeMember(env, user, id, arg) : null;
  }
  if (arg) return null;
  if (what === "lock") return m === "POST" ? lease.acquire(env, user, id) : m === "PUT" ? lease.beat(req, env, user, id) : m === "DELETE" ? lease.release(req, env, user, id) : null;
  if (what === "manifest") return m === "GET" ? sync.manifest(env, user, id) : null;
  if (m !== "POST") return null;
  return what === "have" ? sync.have(req, env, user, id) : what === "plan" ? sync.plan(req, env, user, id) : sync.commit(req, env, user, id);
}
