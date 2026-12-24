/**
 * Voice calls: who is in one, and the WebRTC offer/answer between each pair. No audio goes through here.
 * Rows are dropped as soon as they go stale, so nothing about a call outlives it.
 */
import type { AuthUser } from "./auth";
import { areFriends, type Peer } from "./chat/common";
import { ONLINE_WINDOW } from "./friends";
import { callRoom, evict, pass, relayConfigured } from "./livekit";
import { readSignal } from "./signal";
import { ApiError, type Env, json, now, parseUsername, rateLimit, readJson } from "./util";

export const MAX_MEMBERS = 4;
/** An unanswered call stops ringing after this. */
export const RING_SECONDS = 45;
/** A member who stops asking (closed, crashed, offline) is out after this. */
export const STALE_SECONDS = 40;
/** How often a poll writes "still here". */
const SEEN_EVERY = 10;
/** Polls per user per minute, counted in memory so that limiting them costs no D1 writes (best effort). */
export const POLLS_PER_MINUTE = 90;

interface Member {
  userId: number;
  callId: number;
  state: "ringing" | "joined";
  invitedBy: number;
  rangAt: number;
  joinedAt: number;
  seenAt: number;
}

interface NamedMember extends Member {
  username: string;
}

const MEMBER = "m.user_id AS userId, m.call_id AS callId, m.state AS state, m.invited_by AS invitedBy, m.rang_at AS rangAt, m.joined_at AS joinedAt, m.seen_at AS seenAt";

const alive = (m: Member, t: number) => (m.state === "joined" ? t - m.seenAt <= STALE_SECONDS : t - m.rangAt <= RING_SECONDS);

const memberOf = (env: Env, userId: number) => env.DB.prepare(`SELECT ${MEMBER} FROM call_members m WHERE m.user_id = ?`).bind(userId).first<Member>();

/**
 * The live members of a call. Stale ones are removed, and a call without at least two people, one of
 * them connected, is over. `self` is never considered stale: they are the one asking.
 */
async function roster(env: Env, callId: number, self = 0): Promise<NamedMember[]> {
  const { results } = await env.DB.prepare(`SELECT ${MEMBER}, u.username AS username FROM call_members m JOIN users u ON u.id = m.user_id WHERE m.call_id = ? ORDER BY u.username_lower`)
    .bind(callId)
    .all<NamedMember>();
  const t = now();
  const live = results.filter((m) => m.userId === self || alive(m, t));
  if (live.length < 2 || !live.some((m) => m.state === "joined")) {
    await evictFromRelay(env, callId, results);
    await env.DB.prepare("DELETE FROM calls WHERE id = ?").bind(callId).run();
    return [];
  }
  for (const gone of results.filter((m) => !live.includes(m))) await drop(env, callId, gone.userId);
  return live;
}

/** Out of the relay room too, if the call is on the relay. Call it before deleting their rows. */
async function evictFromRelay(env: Env, callId: number, members: readonly { userId: number }[]): Promise<void> {
  const call = await env.DB.prepare("SELECT created_at AS createdAt FROM calls WHERE id = ? AND sfu = 1").bind(callId).first<{ createdAt: number }>();
  if (!call) return;
  for (const m of members) {
    const user = await env.DB.prepare("SELECT username FROM users WHERE id = ?").bind(m.userId).first<{ username: string }>();
    if (user) await evict(env, callRoom(callId, call.createdAt), user.username);
  }
}

async function drop(env: Env, callId: number, userId: number): Promise<void> {
  await evictFromRelay(env, callId, [{ userId }]);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM call_members WHERE call_id = ? AND user_id = ?").bind(callId, userId),
    env.DB.prepare("DELETE FROM call_signals WHERE call_id = ?1 AND (from_id = ?2 OR to_id = ?2)").bind(callId, userId),
  ]);
}

/** A person's current call, after clearing whatever went stale. */
async function current(env: Env, userId: number): Promise<Member | null> {
  const row = await memberOf(env, userId);
  if (!row) return null;
  if (!alive(row, now())) await drop(env, row.callId, userId);
  await roster(env, row.callId);
  return memberOf(env, userId);
}

async function friendNamed(env: Env, user: AuthUser, username: string): Promise<Peer & { lastSeen: number; presence: string }> {
  const other = await env.DB.prepare("SELECT id, username, last_seen AS lastSeen, status AS presence FROM users WHERE username_lower = ?")
    .bind(username.toLowerCase())
    .first<Peer & { lastSeen: number; presence: string }>();
  if (!other) throw new ApiError(404, "user_not_found", "No user with that name.");
  if (other.id === user.id || !(await areFriends(env, user.id, other.id))) throw new ApiError(403, "not_friends", "You can only call your friends.");
  return other;
}

const busy = () => new ApiError(409, "busy", "That person is in another call.");

function callId(body: Record<string, unknown>): number {
  const id = Number(body.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError(400, "bad_call", "No such call.");
  return id;
}

/** Calls a friend, or adds them to the call you are already in. Answers with the call's id. */
export async function start(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `call:${user.id}`, 12, 60);
  const body = await readJson(req);
  const relay = body.relay === true;
  const other = await friendNamed(env, user, parseUsername(body.username));
  const t = now();
  if (other.presence === "invisible" || t - other.lastSeen > ONLINE_WINDOW) throw new ApiError(409, "offline", "That friend is not online.");

  const theirs = await current(env, other.id);
  const mine = await current(env, user.id);
  if (mine && theirs && mine.callId === theirs.callId) {
    // They were calling you: calling back answers.
    if (mine.state === "ringing") await join(env, user.id, mine.callId, relay);
    return json({ id: mine.callId });
  }
  if (mine?.state === "ringing") throw new ApiError(409, "answer_first", "Answer or decline the incoming call first.");
  if (theirs) throw busy();

  const invite = (id: number) =>
    env.DB.prepare(
      "INSERT INTO call_members (user_id, call_id, state, invited_by, rang_at) SELECT ?1, ?2, 'ringing', ?3, ?4 WHERE (SELECT COUNT(*) FROM call_members WHERE call_id = ?2) < ?5",
    ).bind(other.id, id, user.id, t, MAX_MEMBERS);

  if (mine) {
    // Whether I can use the relay may not be on record yet.
    await env.DB.prepare("UPDATE call_members SET relay = ? WHERE user_id = ?").bind(relay ? 1 : 0, user.id).run();
    for (const m of await roster(env, mine.callId, user.id)) {
      // Everyone in a call learns everyone else's network address, so each pair must be friends.
      if (m.userId !== user.id && !(await areFriends(env, other.id, m.userId))) {
        throw new ApiError(403, "not_all_friends", "That friend is not friends with everyone in the call.");
      }
    }
    const added = await invite(mine.callId).run().catch(() => null);
    if (!added) throw busy();
    if (!added.meta.changes) throw new ApiError(409, "call_full", `Calls hold up to ${MAX_MEMBERS} people.`);
    return json({ id: mine.callId }, 201);
  }

  const made = await env.DB.prepare("INSERT INTO calls (created_at) VALUES (?)").bind(t).run();
  const id = Number(made.meta.last_row_id);
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO call_members (user_id, call_id, state, invited_by, rang_at, joined_at, seen_at, relay) VALUES (?1, ?2, 'joined', ?1, ?3, ?3, ?3, ?4)").bind(user.id, id, t, relay ? 1 : 0),
      invite(id),
    ]);
  } catch {
    // Someone took one of the two seats in the meantime.
    await env.DB.prepare("DELETE FROM calls WHERE id = ?").bind(id).run();
    throw busy();
  }
  return json({ id }, 201);
}

async function join(env: Env, userId: number, id: number, relay: boolean): Promise<void> {
  const t = now();
  // A launcher that cannot use the relay would be in the call without hearing anything.
  const r = await env.DB.prepare(
    "UPDATE call_members SET state = 'joined', joined_at = ?1, seen_at = ?1, relay = ?5 WHERE user_id = ?2 AND call_id = ?3 AND state = 'ringing' AND rang_at >= ?1 - ?4 AND (?5 = 1 OR (SELECT sfu FROM calls WHERE id = ?3) = 0)",
  )
    .bind(t, userId, id, RING_SECONDS, relay ? 1 : 0)
    .run();
  if (r.meta.changes) return;
  const me = await memberOf(env, userId);
  if (me?.callId !== id) throw new ApiError(404, "call_ended", "That call already ended.");
  if (me.state === "ringing") throw new ApiError(409, "update_required", "This call uses the relay server. Update Litoral Launcher to join it.");
}

export async function accept(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `callans:${user.id}`, 30, 60);
  const body = await readJson(req);
  await join(env, user.id, callId(body), body.relay === true);
  return json({ ok: true });
}

/** Hangs up, or declines while ringing. Always succeeds: the end state is what was asked for. */
export async function leave(req: Request, env: Env, user: AuthUser): Promise<Response> {
  const id = callId(await readJson(req));
  if ((await memberOf(env, user.id))?.callId === id) {
    await drop(env, id, user.id);
    await roster(env, id);
  }
  return json({ ok: true });
}

export async function signal(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `sig:${user.id}`, 60, 60);
  const { body, kind, sdp, to } = await readSignal(req);
  const id = callId(body);
  const other = await friendNamed(env, user, to);
  const { results } = await env.DB.prepare(`SELECT ${MEMBER} FROM call_members m WHERE m.call_id = ? AND m.user_id IN (?, ?) AND m.state = 'joined'`).bind(id, user.id, other.id).all<Member>();
  if (results.length !== 2) throw new ApiError(404, "call_ended", "That call already ended.");
  // One offer and one answer per pair at most: a newer one replaces the old.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM call_signals WHERE call_id = ? AND from_id = ? AND to_id = ? AND kind = ?").bind(id, user.id, other.id, kind),
    env.DB.prepare("INSERT INTO call_signals (call_id, from_id, to_id, kind, body) VALUES (?, ?, ?, ?, ?)").bind(id, user.id, other.id, kind, sdp),
  ]);
  return json({ ok: true }, 201);
}

const polls = new Map<number, { start: number; count: number }>();

export function throttle(userId: number): void {
  const t = now();
  const w = polls.get(userId);
  if (!w || t - w.start >= 60) {
    if (polls.size > 5_000) polls.clear();
    polls.set(userId, { start: t, count: 1 });
  } else if (++w.count > POLLS_PER_MINUTE) {
    throw new ApiError(429, "rate_limited", "Too many requests. Try again in a minute.");
  }
}

/**
 * My call, if any, and the signals sent to me after `after`. With no call this is a single indexed read,
 * because launchers ask it every few seconds while friends are online.
 */
export async function poll(env: Env, user: AuthUser, url: URL): Promise<Response> {
  throttle(user.id);
  const none = () => json({ call: null, signals: [] });
  const me = await memberOf(env, user.id);
  if (!me) return none();
  const t = now();
  if (!alive(me, t)) {
    await drop(env, me.callId, user.id);
    await roster(env, me.callId);
    return none();
  }
  if (t - me.seenAt >= SEEN_EVERY) await env.DB.prepare("UPDATE call_members SET seen_at = ? WHERE user_id = ?").bind(t, user.id).run();
  const members = await roster(env, me.callId, user.id);
  if (!members.length) return none();

  const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
  if (after) await env.DB.prepare("DELETE FROM call_signals WHERE to_id = ? AND id <= ?").bind(user.id, after).run();
  const { results } = await env.DB.prepare(
    "SELECT s.id AS id, u.username AS sender, s.kind AS kind, s.body AS sdp FROM call_signals s JOIN users u ON u.id = s.from_id WHERE s.to_id = ? AND s.id > ? AND s.call_id = ? ORDER BY s.id LIMIT 8",
  )
    .bind(user.id, after, me.callId)
    .all<{ id: number; sender: string; kind: string; sdp: string }>();
  const inviter = members.find((m) => m.userId === me.invitedBy);
  const room = await env.DB.prepare("SELECT sfu FROM calls WHERE id = ?").bind(me.callId).first<{ sfu: number }>();
  return json({
    now: t,
    call: {
      id: me.callId,
      sfu: !!room?.sfu,
      joinedAt: me.joinedAt,
      state: me.state,
      // Empty when whoever invited me has already left.
      from: inviter && inviter.userId !== user.id ? inviter.username : "",
      members: members.filter((m) => m.userId !== user.id).map((m) => ({ username: m.username, state: m.state, joinedAt: m.joinedAt })),
    },
    signals: results.map((s) => ({ id: s.id, from: s.sender, kind: s.kind, sdp: s.sdp })),
  });
}

async function joinedIn(env: Env, userId: number, id: number): Promise<{ sfu: number; createdAt: number }> {
  const row = await env.DB.prepare("SELECT c.sfu AS sfu, c.created_at AS createdAt FROM call_members m JOIN calls c ON c.id = m.call_id WHERE m.user_id = ? AND m.call_id = ? AND m.state = 'joined'")
    .bind(userId, id)
    .first<{ sfu: number; createdAt: number }>();
  if (!row) throw new ApiError(404, "call_ended", "That call already ended.");
  return row;
}

/** Someone could not connect directly: the whole call moves to the relay, if there is one. */
export async function escalate(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `vrelay:${user.id}`, 20, 60);
  const id = callId(await readJson(req));
  await joinedIn(env, user.id, id);
  if (!relayConfigured(env)) return json({ sfu: false });
  // In one statement with the check, so nobody who cannot follow slips in between.
  const moved = await env.DB.prepare("UPDATE calls SET sfu = 1 WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM call_members WHERE call_id = ?1 AND state = 'joined' AND relay = 0)").bind(id).run();
  return json(moved.meta.changes ? { sfu: true } : { sfu: false, outdated: true });
}

export async function token(req: Request, env: Env, user: AuthUser): Promise<Response> {
  await rateLimit(env, `lktoken:${user.id}`, 12, 60);
  const id = callId(await readJson(req));
  const call = await joinedIn(env, user.id, id);
  if (!call.sfu) throw new ApiError(409, "relay_not_needed", "This call connects directly.");
  return json(await pass(env, callRoom(id, call.createdAt), user.username));
}

/** Every few minutes: whoever stopped asking is put out of the relay, even if nobody else is asking. */
export async function sweep(env: Env): Promise<void> {
  const { results } = await env.DB.prepare("SELECT DISTINCT m.call_id AS id FROM call_members m JOIN calls c ON c.id = m.call_id WHERE c.sfu = 1 AND m.state = 'joined' AND m.seen_at < ? LIMIT 10")
    .bind(now() - STALE_SECONDS)
    .all<{ id: number }>();
  for (const call of results) await roster(env, call.id);
}

/** Leaving for good (account deleted). */
export async function forget(env: Env, userId: number): Promise<void> {
  const me = await memberOf(env, userId);
  if (!me) return;
  await drop(env, me.callId, userId);
  await roster(env, me.callId);
}

/** Daily: calls nobody closed. Members and signals go with them. */
export async function cleanup(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM calls WHERE created_at < ?").bind(now() - 24 * 3600).run();
}
