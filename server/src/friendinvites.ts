/**
 * "Invite with a link". A signed-in player creates a single-use code, shares `<site>/i/<code>`, and whoever
 * redeems it becomes their friend. The code is the inviter's consent, so there is no request to accept.
 * Nothing about where someone is hosting is ever told here: friends ask GET /v1/friends/:name/join as usual.
 */
import type { AuthUser } from "./auth";
import { MAX_FRIENDS, ONLINE_WINDOW, pairKey } from "./friends";
import { type Blockable, BLOCK_COLUMNS, isBlocked } from "./sanctions";
import { ApiError, type Env, json, now, rateLimitCheck, rateLimitHit, readJson, sha256Hex } from "./util";

const DAY = 24 * 3600;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 14;
/** Links that can be waiting at the same time, per account. */
const MAX_ACTIVE = 10;
/** 32 symbols (no 0/O/1/I), so a random byte maps without bias. 16 of them are 80 bits. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_RE = new RegExp(`^[${ALPHABET}]{16}$`);

const clientIp = (req: Request) => req.headers.get("cf-connecting-ip") ?? "local";

const invalid = () => new ApiError(404, "invite_invalid", "That invitation does not exist, expired, was revoked or was already used.");

const newCode = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => ALPHABET[b % ALPHABET.length]).join("").replace(/(.{4})(?=.)/g, "$1-");

/** People paste codes with or without dashes and in either case. */
async function codeHash(v: unknown): Promise<string> {
  const code = typeof v === "string" && v.length <= 40 ? v.replace(/[\s-]/g, "").toUpperCase() : "";
  if (!CODE_RE.test(code)) throw invalid();
  return sha256Hex(`friend-invite:${code}`);
}

export async function create(req: Request, env: Env, user: AuthUser): Promise<Response> {
  // Bad input is rejected before touching the database. Every attempt that reaches the insert costs 1 counter write.
  const days = (await readJson(req)).days ?? DEFAULT_DAYS;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new ApiError(400, "bad_days", `days must be a whole number from 1 to ${MAX_DAYS}.`);
  }
  await rateLimitCheck(env, `finv:${user.id}`, 20, 3600);
  await rateLimitHit(env, `finv:${user.id}`, 3600);
  const t = now();
  const code = newCode();
  const expiresAt = t + days * DAY;
  // The limit is part of the insert, so two requests at once cannot pass it.
  const r = await env.DB.prepare(
    `INSERT INTO friend_invites (code_hash, from_id, created_at, expires_at)
     SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COUNT(*) FROM friend_invites WHERE from_id = ?2 AND used_by IS NULL AND expires_at > ?3) < ?5`,
  )
    .bind(await codeHash(code), user.id, t, expiresAt, MAX_ACTIVE)
    .run();
  if (!r.meta.changes) throw new ApiError(409, "invite_limit", `You already have ${MAX_ACTIVE} invitations waiting. Revoke one first.`);
  const origin = new URL(req.url).origin;
  return json({ id: Number(r.meta.last_row_id), code, url: `${origin}/i/${code}`, link: `litoral://invite/${code}`, expiresAt }, 201);
}

/** My invitations that have not expired. The code itself cannot be shown again: only its hash is kept. */
export async function listMine(env: Env, user: AuthUser): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT i.id, i.created_at AS createdAt, i.expires_at AS expiresAt, i.used_at AS usedAt, u.username AS usedBy
       FROM friend_invites i LEFT JOIN users u ON u.id = i.used_by
      WHERE i.from_id = ? AND i.expires_at > ? ORDER BY i.id DESC LIMIT 30`,
  )
    .bind(user.id, now())
    .all();
  return json({ invites: results });
}

export async function revoke(env: Env, user: AuthUser, id: number): Promise<Response> {
  const r = await env.DB.prepare("DELETE FROM friend_invites WHERE id = ? AND from_id = ?").bind(id, user.id).run();
  if (!r.meta.changes) throw new ApiError(404, "not_found", "No such invitation.");
  return json({ ok: true });
}

interface Invite extends Blockable {
  id: number;
  fromId: number;
  usedBy: number | null;
  expiresAt: number;
  username: string;
  lastSeen: number;
  presence: string;
  skinHash: string | null;
  joinAt: number | null;
}

/** A live invitation and its creator. One from a sanctioned account does not exist for anyone. */
async function find(env: Env, hash: string): Promise<Invite> {
  const row = await env.DB.prepare(
    `SELECT i.id AS id, i.from_id AS fromId, i.used_by AS usedBy, i.expires_at AS expiresAt,
            u.username AS username, u.last_seen AS lastSeen, u.status AS presence, s.hash AS skinHash, j.updated_at AS joinAt, ${BLOCK_COLUMNS}
       FROM friend_invites i JOIN users u ON u.id = i.from_id
       LEFT JOIN skins s ON s.user_id = u.id
       LEFT JOIN presence_join j ON j.user_id = u.id
      WHERE i.code_hash = ? AND i.expires_at > ?`,
  )
    .bind(hash, now())
    .first<Invite>();
  if (!row || isBlocked(row)) throw invalid();
  return row;
}

const areFriends = async (env: Env, a: number, b: number) =>
  !!(await env.DB.prepare("SELECT 1 AS ok FROM friendships WHERE pair_key = ? AND status = 'accepted'").bind(pairKey(a, b)).first());

/**
 * What the invitation page and the launcher show before anything happens. `viewer` is null without a token.
 * A used code answers only to the two people involved.
 */
export async function lookup(req: Request, env: Env, viewer: AuthUser | null): Promise<Response> {
  // Writes cost the shared free quota, so only misses are counted (brute force is all misses): a valid
  // lookup is reads only. A malformed code never reaches the database at all.
  const hash = await codeHash((await readJson(req)).code);
  const key = `finvl:${clientIp(req)}`;
  await rateLimitCheck(env, key, 60, 600);
  try {
    return await lookupOf(env, hash, viewer);
  } catch (e) {
    if (e instanceof ApiError && e.code === invalid().code) await rateLimitHit(env, key, 600);
    throw e;
  }
}

async function lookupOf(env: Env, hash: string, viewer: AuthUser | null): Promise<Response> {
  const invite = await find(env, hash);
  let relation: "anonymous" | "self" | "friends" | "none" = "anonymous";
  if (viewer) relation = viewer.id === invite.fromId ? "self" : (await areFriends(env, viewer.id, invite.fromId)) ? "friends" : "none";
  // A used code answers only its creator, and the person who used it while they are still friends.
  if (invite.usedBy !== null && relation !== "self" && !(relation === "friends" && invite.usedBy === viewer?.id)) throw invalid();
  const t = now();
  const hosting = invite.presence !== "invisible" && invite.joinAt !== null && t - invite.joinAt <= ONLINE_WINDOW && t - invite.lastSeen <= ONLINE_WINDOW;
  return json({
    inviter: { username: invite.username, skinUrl: invite.skinHash ? `/textures/${invite.skinHash}` : null },
    hosting,
    relation,
    used: invite.usedBy !== null,
    expiresAt: invite.expiresAt,
  });
}

export async function redeem(req: Request, env: Env, user: AuthUser): Promise<Response> {
  // Counted (1 write) only when something real happens or it fails; repeating a link that already worked is reads only.
  const hash = await codeHash((await readJson(req)).code);
  const key = `finvr:${user.id}`;
  await rateLimitCheck(env, key, 20, 3600);
  let counted = true;
  try {
    const res = await redeemOf(env, user, hash, () => (counted = false));
    if (counted) await rateLimitHit(env, key, 3600);
    return res;
  } catch (e) {
    await rateLimitHit(env, key, 3600);
    throw e;
  }
}

async function redeemOf(env: Env, user: AuthUser, hash: string, free: () => void): Promise<Response> {
  const invite = await find(env, hash);
  if (invite.fromId === user.id) throw new ApiError(400, "self", "That is your own invitation.");
  const done = (already: boolean) => {
    if (already) free();
    return json({ status: "accepted", username: invite.username, already });
  };

  const pair = pairKey(user.id, invite.fromId);
  const existing = await env.DB.prepare("SELECT status FROM friendships WHERE pair_key = ?").bind(pair).first<{ status: string }>();
  // Clicking the same link again is fine. A code is not spent on people who are friends already.
  if (existing?.status === "accepted" && (invite.usedBy === null || invite.usedBy === user.id)) return done(true);
  if (invite.usedBy !== null) throw invalid();

  if (!existing) {
    const count = async (id: number) =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM friendships WHERE requester_id = ?1 OR addressee_id = ?1").bind(id).first<{ n: number }>())?.n ?? 0;
    if ((await count(user.id)) >= MAX_FRIENDS) throw new ApiError(409, "friend_limit", `Friend list is full (${MAX_FRIENDS}).`);
    if ((await count(invite.fromId)) >= MAX_FRIENDS) throw new ApiError(409, "inviter_friend_limit", "The friend list of the person who invited you is full.");
  }

  // One transaction: the friendship is made only while the code is unused, and the code is spent with it.
  const t = now();
  const [, spent] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO friendships (requester_id, addressee_id, pair_key, status, created_at)
       SELECT ?1, ?2, ?3, 'accepted', ?4 FROM friend_invites WHERE id = ?5 AND used_by IS NULL
       ON CONFLICT (pair_key) DO UPDATE SET status = 'accepted'`,
    ).bind(invite.fromId, user.id, pair, t, invite.id),
    env.DB.prepare("UPDATE friend_invites SET used_by = ?, used_at = ? WHERE id = ? AND used_by IS NULL").bind(user.id, t, invite.id),
  ]);
  if (!spent!.meta.changes) throw invalid();
  return done(false);
}

/** Daily: expired invitations are of no use to anyone. */
export async function cleanup(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM friend_invites WHERE expires_at <= ?").bind(now()).run();
}

/** GET /i/<code>: the same static page for every code; the script reads the code from the address. */
export async function page(req: Request, env: Env): Promise<Response> {
  if (!env.ASSETS) throw new ApiError(404, "not_found", "Not found.");
  const asset = await env.ASSETS.fetch(new Request(new URL("/invite", req.url), { method: req.method }));
  const res = new Response(asset.body, asset);
  res.headers.set("x-robots-tag", "noindex");
  res.headers.set("referrer-policy", "no-referrer");
  res.headers.set("content-security-policy", "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'");
  return res;
}
