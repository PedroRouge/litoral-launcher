/** Files of channels that no longer exist. */
import { dropFiles } from "../chat/files";
import { filesEnabled } from "../chat/storage";
import type { Env } from "../util";

/** Best effort right away; whatever is left (or fails) is taken by the daily cleanup. */
export async function purgeChannelFiles(env: Env, channelIds: number[]): Promise<void> {
  if (!filesEnabled(env) || !channelIds.length) return;
  const marks = channelIds.map(() => "?").join(",");
  const { results } = await env.DB.prepare(`SELECT id, path FROM attachments WHERE channel_id IN (${marks}) LIMIT 80`)
    .bind(...channelIds)
    .all<{ id: number; path: string }>();
  if (results.length) await dropFiles(env, results).catch((e) => console.error("channel purge failed", e));
}
