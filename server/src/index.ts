import * as admin from "./admin";
import * as audit from "./audit";
import { authenticate, changePassword, deleteAccount, deleteWithCredentials, login, logout, register, updateEmail, type AuthUser } from "./auth";
import * as calls from "./calls";
import * as cf from "./cf";
import * as chatFiles from "./chat/files";
import * as signals from "./chat/signals";
import { communityInbox } from "./communities/inbox";
import { communityRoute } from "./communities/routes";
import { download } from "./download";
import * as friendInvites from "./friendinvites";
import * as friends from "./friends";
import * as gameInvites from "./gameinvites";
import * as messages from "./messages";
import * as news from "./news";
import * as relay from "./relay";
import * as reports from "./reports";
import * as sanctions from "./sanctions";
import { disabled, publicStatus, requireVersion, type Settings } from "./settings";
import { cleanup as sharedCleanup } from "./shared/mailbox";
import { sharedRoute } from "./shared/routes";
import * as skins from "./skins";
import * as voiceRooms from "./voice/rooms";
import { voiceRoute } from "./voice/routes";
import * as yggdrasil from "./yggdrasil";
import { purgeExpired } from "./housekeeping";
import { ApiError, type Env, json } from "./util";

/**
 * The switches, enforced in one place. Leaving, hanging up and deleting always work; polls of a call that is
 * off answer "no call", so launchers that do not know about switches hang up quietly instead of erroring.
 * Whoever is running a shared server can still upload it, or the world would fork.
 */
async function switchedOff(env: Env, user: AuthUser, method: string, path: string, on: Settings["features"]): Promise<Response | null> {
  if (method === "DELETE" || path.endsWith("/leave")) return null;
  const voice = path === "/v1/calls" || path.startsWith("/v1/calls/") || path.startsWith("/v1/voice/") || /^\/v1\/communities\/\d+\/voice$/.test(path);
  const community = path === "/v1/communities" || path.startsWith("/v1/communities/") || path.startsWith("/v1/channels/") || path.startsWith("/v1/voice/");
  const upload = method === "POST" && (path === "/v1/messages/files" || /^\/v1\/channels\/\d+\/files$/.test(path));
  // Starting, inviting, taking the turn and moving files. Listing, the heartbeat and releasing stay.
  const sharing =
    (path === "/v1/shared" && method === "POST") ||
    /^\/v1\/shared\/[^/]+\/(?:chunks\/[^/]+|plan|commit|members)$/.test(path) ||
    (/^\/v1\/shared\/[^/]+\/lock$/.test(path) && method === "POST");
  if (!(voice && !on.voice) && !(community && !on.communities) && !(upload && !on.uploads) && !(sharing && !on.sharing)) return null;
  const publishing = method !== "GET" ? /^\/v1\/shared\/([^/]+)\/(?:chunks\/[^/]+|plan|commit)$/.exec(path) : null;
  if (publishing && (await holdsTurn(env, user.id, publishing[1]!))) return null;
  if (method === "GET" && (path === "/v1/calls" || /^\/v1\/voice\/\d+$/.test(path))) return json({ call: null, signals: [] });
  throw disabled();
}

/**
 * What keeps a running shared server alive: renewing and freeing its turn, and publishing its world.
 * Returns the server id, so whoever holds the turn is not cut off by a newer required version.
 */
function turnUpkeep(method: string, path: string): string | null {
  const r = /^\/v1\/shared\/([^/]+)\/(lock|plan|commit|chunks\/[^/]+)$/.exec(path);
  if (!r || method === "GET" || (r[2] === "lock" && method === "POST")) return null;
  return r[1]!;
}

const holdsTurn = async (env: Env, userId: number, serverId: string) =>
  !!(await env.DB.prepare("SELECT 1 AS ok FROM shared_servers WHERE id = ? AND lock_user = ?").bind(serverId, userId).first());

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const { pathname } = url;
  const m = req.method;

  if (pathname === "/v1/health" && m === "GET") return json({ ok: true });
  if (pathname === "/download" && (req.method === "GET" || req.method === "HEAD")) return download(req, env);
  if (/^\/i\/[^/]{1,64}\/?$/.test(pathname) && (m === "GET" || m === "HEAD")) return friendInvites.page(req, env);
  const proxyMatch = /^\/cf\/v1(\/.*)$/.exec(pathname);
  if (proxyMatch) return cf.proxy(req, env, proxyMatch[1]!);
  const yg = /^\/yggdrasil(\/.*)?$/.exec(pathname);
  if (yg) return yggdrasil.handle(req, env, yg[1] ?? "");

  if (pathname === "/v1/register" && m === "POST") return register(req, env);
  if (pathname === "/v1/login" && m === "POST") return login(req, env);
  if (pathname === "/v1/logout" && m === "POST") return logout(req, env);
  if (pathname === "/v1/account/delete" && m === "POST") return deleteWithCredentials(req, env);
  if (pathname === "/v1/status" && m === "GET") return json(await publicStatus(env), 200, { "cache-control": "public, max-age=30" });
  if (pathname === "/v1/news" && m === "GET") return news.list(env);

  const sk = /^\/(?:skins|textures)\/([0-9a-f]{64})(?:\.png)?$/.exec(pathname);
  if (sk && m === "GET") return skins.serve(env, sk[1]!);

  if (!pathname.startsWith("/v1/")) throw new ApiError(404, "not_found", "Not found.");
  // Anonymous on purpose: no token is read, so a report is never tied to an account.
  if (pathname === "/v1/reports" && m === "POST") return reports.create(req, env);
  const rep = /^\/v1\/reports\/([^/]{1,40})$/.exec(pathname);
  if (rep && m === "DELETE") return reports.erase(req, env, rep[1]!);
  // Open to anyone holding a code. A token, when sent, only adds how that account relates to the inviter.
  if (pathname === "/v1/friend-invites/lookup" && m === "POST") {
    await requireVersion(req, env);
    const viewer = req.headers.has("authorization") ? await authenticate(req, env, true) : null;
    return friendInvites.lookup(req, env, viewer);
  }
  const forLauncher = pathname === "/v1/presence" || pathname === "/v1/relay/ticket" || pathname === "/v1/skin" || pathname === "/v1/messages" || pathname.startsWith("/v1/messages/") || pathname.startsWith("/v1/files/") || pathname === "/v1/calls" || pathname.startsWith("/v1/calls/") || pathname === "/v1/friends" || pathname.startsWith("/v1/friends/") || pathname === "/v1/game-invites" || pathname.startsWith("/v1/game-invites/") || pathname === "/v1/friend-invites" || pathname.startsWith("/v1/friend-invites/") || pathname === "/v1/communities" || pathname.startsWith("/v1/communities/") || pathname.startsWith("/v1/channels/") || pathname === "/v1/shared" || pathname.startsWith("/v1/shared/") || pathname.startsWith("/v1/voice/");
  // A required update never stops a server that is on: its keeper may be an older build. It may also
  // renew the tunnel (the relay ticket), or friends would lose a server that is still running.
  const upkeep = turnUpkeep(m, pathname);
  if (forLauncher && upkeep === null && pathname !== "/v1/relay/ticket") await requireVersion(req, env);
  const allowTemporary = (pathname === "/v1/me" && m === "GET") || (pathname === "/v1/me/password" && m === "POST");
  const user = await authenticate(req, env, forLauncher, allowTemporary);
  if (upkeep !== null && !(await holdsTurn(env, user.id, upkeep))) await requireVersion(req, env);
  // `server` rides on what launchers already ask for, so news, notices and switches need no new polling.
  const server = forLauncher ? await publicStatus(env) : null;
  if (server) {
    const off = await switchedOff(env, user, m, pathname, server.features);
    if (off) return off;
  }

  if (pathname === "/v1/me" && m === "GET") return json({ user });
  if (pathname === "/v1/me/password" && m === "POST") return changePassword(req, env, user);
  if (pathname === "/v1/me" && m === "PATCH") return updateEmail(req, env, user);
  if (pathname === "/v1/skin" && m === "PUT") return skins.upload(req, env, user);
  if (pathname === "/v1/skin" && m === "GET") return skins.mine(env, user);
  if (pathname === "/v1/skin" && m === "DELETE") return skins.remove(env, user);
  if (pathname.startsWith("/v1/admin/")) return admin.handle(req, env, user, url);
  if (pathname === "/v1/me" && m === "DELETE") return deleteAccount(req, env, user);
  if (pathname === "/v1/game-invites" && m === "POST") return gameInvites.create(req, env, user);
  if (pathname === "/v1/game-invites" && m === "GET") return gameInvites.listMine(env, user);
  const gi = /^\/v1\/game-invites\/(\d+)$/.exec(pathname);
  if (gi && m === "DELETE") return gameInvites.remove(env, user, Number(gi[1]));
  if (pathname === "/v1/friend-invites" && m === "POST") return friendInvites.create(req, env, user);
  if (pathname === "/v1/friend-invites" && m === "GET") return friendInvites.listMine(env, user);
  if (pathname === "/v1/friend-invites/redeem" && m === "POST") return friendInvites.redeem(req, env, user);
  const fi = /^\/v1\/friend-invites\/(\d{1,15})$/.exec(pathname);
  if (fi && m === "DELETE") return friendInvites.revoke(env, user, Number(fi[1]));
  if (pathname === "/v1/messages" && m === "POST") return messages.send(req, env, user);
  if (pathname === "/v1/messages" && m === "GET") return messages.conversation(env, user, url);
  if (pathname === "/v1/messages/unread" && m === "GET") return messages.unread(env, user, { ...(server!.features.communities ? await communityInbox(env, user) : { communities: [], invites: [] }), server, passwordResetAt: user.passwordResetAt ?? null });
  if (pathname === "/v1/messages/reactions" && m === "POST") return signals.react(req, env, user);
  if (pathname === "/v1/messages/typing" && m === "POST") return signals.typing(req, env, user);
  if (pathname === "/v1/messages/files" && m === "POST") return chatFiles.upload(req, env, user, url);
  const file = /^\/v1\/files\/(\d{1,15})$/.exec(pathname);
  if (file && m === "GET") return chatFiles.download(env, user, Number(file[1]));
  if (pathname === "/v1/calls" && m === "GET") return calls.poll(env, user, url);
  if (pathname === "/v1/calls" && m === "POST") return calls.start(req, env, user);
  if (pathname === "/v1/calls/accept" && m === "POST") return calls.accept(req, env, user);
  if (pathname === "/v1/calls/leave" && m === "POST") return calls.leave(req, env, user);
  if (pathname === "/v1/calls/signal" && m === "POST") return calls.signal(req, env, user);
  if (pathname === "/v1/calls/escalate" && m === "POST") return calls.escalate(req, env, user);
  if (pathname === "/v1/calls/token" && m === "POST") return calls.token(req, env, user);
  if (pathname === "/v1/relay/ticket" && m === "POST") return relay.ticket(env, user);
  if (pathname === "/v1/presence" && m === "PUT") return friends.setPresence(req, env, user, server!);
  if (pathname === "/v1/friends" && m === "GET") return friends.list(env, user);
  if (pathname === "/v1/friends/requests" && m === "POST") return friends.request(req, env, user);

  let r = /^\/v1\/friends\/requests\/(\d+)\/(accept|decline)$/.exec(pathname);
  if (r && m === "POST") return friends.respond(env, user, Number(r[1]), r[2] === "accept");
  r = /^\/v1\/friends\/([A-Za-z0-9_]{3,16})\/join$/.exec(pathname);
  if (r && m === "GET") return friends.join(env, user, r[1]!);
  r = /^\/v1\/friends\/([A-Za-z0-9_]{3,16})$/.exec(pathname);
  if (r && m === "DELETE") return friends.remove(env, user, r[1]!);

  const shared = sharedRoute(req, env, user, pathname);
  if (shared) return shared;

  const community = communityRoute(req, env, user, url);
  if (community) return community;
  const voice = voiceRoute(req, env, user, url);
  if (voice) return voice;

  throw new ApiError(404, "not_found", "Not found.");
}

/** Frees hung presence (see wrangler.toml); the other schedule is the daily cleanup. */
const PRESENCE_CRON = "*/5 * * * *";

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (e) {
      if (e instanceof ApiError) return json({ error: { code: e.code, message: e.message, ...e.extra } }, e.status);
      console.error(e);
      return json({ error: { code: "internal", message: "Something went wrong." } }, 500);
    }
  },
  async scheduled(event: ScheduledController, env: Env): Promise<void> {
    await calls.sweep(env);
    await voiceRooms.sweep(env);
    if (event.cron === PRESENCE_CRON) return;
    // Each task on its own: one that throws must not stop the others, purgeExpired least of all.
    const tasks = [
      () => calls.cleanup(env),
      () => chatFiles.cleanup(env),
      () => sharedCleanup(env),
      () => audit.cleanup(env),
      () => sanctions.cleanup(env),
      () => friendInvites.cleanup(env),
      () => reports.cleanup(env),
      () => purgeExpired(env),
    ];
    const done = await Promise.allSettled(tasks.map((run) => run()));
    // Report the failure (the run shows as failed) only after every task had its turn.
    const failed = done.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
  },
} satisfies ExportedHandler<Env>;
