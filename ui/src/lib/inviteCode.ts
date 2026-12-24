/** Same rules as `launcher_core::friend_invites`: only the code is ever kept, never a pasted host. */

function clean(raw: string): string | null {
  const code = raw.replace(/[\s-]/g, "").toUpperCase();
  return /^[A-HJ-NP-Z2-9]{16}$/.test(code) ? code : null;
}

/** A code, an `…/i/<code>` web link or a `litoral://invite/<code>` link. */
export function codeFromText(input: string): string | null {
  const text = input.trim();
  if (!text || text.length > 256) return null;
  const link = /^litoral:\/\/invite\/([^/]*)\/?$/i.exec(text);
  if (link) return clean(link[1]!);
  if (/^https?:\/\//i.test(text)) {
    const path = text.split(/[?#]/)[0]!.replace(/\/$/, "");
    const web = /\/i\/([^/]*)$/.exec(path);
    return web ? clean(web[1]!) : null;
  }
  return clean(text);
}

/** `ABCD-EFGH-2345-6789`, as the invitation page shows it. */
export const dashed = (code: string): string => code.replace(/[^A-Za-z0-9]/g, "").replace(/(.{4})(?=.)/g, "$1-");
