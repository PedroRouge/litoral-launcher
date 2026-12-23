import type { Env } from "./util";

const REPO = "PedroRouge/litoral-launcher";
const LATEST = `https://github.com/${REPO}/releases/latest`;
const PREFIX = `https://github.com/${REPO}/releases/download/`;
/** A stable-named setup that every release carries, so /download never needs to know the version. */
const SETUP = `${LATEST}/download/Litoral-Launcher-Setup.exe`;

/**
 * GET /download: sends the browser straight to the newest Windows installer, so people never land on a
 * GitHub page. Prefers the stable-named setup; older releases fall back to the installer listed in latest.json.
 */
export async function download(_req: Request, _env: Env): Promise<Response> {
  const go = (url: string) => new Response(null, { status: 302, headers: { location: url, "cache-control": "public, max-age=300" } });
  try {
    const head = await fetch(SETUP, { method: "HEAD", redirect: "follow" });
    if (head.ok) return go(SETUP);
    const res = await fetch(`${LATEST}/download/latest.json`, { redirect: "follow" });
    if (res.ok) {
      const meta = (await res.json()) as { platforms?: Record<string, { url?: string }> };
      const url = meta.platforms?.["windows-x86_64"]?.url;
      if (typeof url === "string" && url.startsWith(PREFIX)) return go(url);
    }
  } catch { /* fall through to the release page */ }
  return go(LATEST);
}
