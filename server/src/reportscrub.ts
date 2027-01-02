/**
 * Second cleaning of a report, on the server. The launcher already removes personal data; this pass does not
 * trust it. Every rule is idempotent (cleaning clean text changes nothing) and never throws.
 */

/** Hosts that say nothing about a person and help to diagnose downloads and logins. */
const PUBLIC_HOSTS = /(?:^|\.)(?:minecraft\.net|mojang\.com|minecraftservices\.com|github\.com|githubusercontent\.com|modrinth\.com|curseforge\.com|forgecdn\.net|fabricmc\.net|minecraftforge\.net|neoforged\.net|litoralabs\.vexy\.host|workers\.dev|cloudflare\.com|localhost)$/i;

const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,24}/g;

const TUNNEL = /\b(?:[a-z0-9-]{1,63}\.){1,6}(?:trycloudflare\.com|playit\.gg|ply\.gg|ngrok(?:-free)?\.(?:io|app|dev)|duckdns\.org|serveo\.net|loca\.lt)\b/gi;

const RULES: [RegExp, string | ((...m: string[]) => string)][] = [
  // Secrets first, so nothing below sees a half-cleaned token.
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[jwt]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [token]"],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, "Basic [token]"],
  [/\b(access[_-]?token|session[_-]?id|token|secret|password|passwd|pwd|api[_-]?key|hostname|host[_-]?name|computername|userdomain|username|user[_-]?name|logname)(["']?\s*[:=]\s*["']?)(?!\[)[^\s"'&,;]{2,}/gi, (_m, k, sep) => `${k}${sep}[redacted]`],
  [/\b(Setting user|UUID of player|Logged in as)(:?\s+)(?!\[)[^\s,;]+/gi, (_m, k, sep) => `${k}${sep}[user]`],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[uuid]"],
  [/\b[0-9a-f]{32,}\b/gi, "[hex]"],
  // Where a person is named: home folders on every system.
  [/([A-Za-z]:[\\/]{1,2}(?:Users|Documents and Settings)[\\/]{1,2})(?:[^\\/"'<>|:*?\r\n]{1,40}?(?=[\\/])|[^\\/\s"'<>|:*?]+)/gi, (_m, p) => `${p}[user]`],
  [/(\\\\wsl\$[\\/]+)[^\\/\s"']+/gi, (_m, p) => `${p}[distro]`],
  [/(\/(?:home|Users)\/)(?!\[)[^/\s"':]+/g, (_m, p) => `${p}[user]`],
  [/(\/run\/user\/)\d+/g, (_m, p) => `${p}[uid]`],
  [/(\/tmp\/\.mount_)[^/\s"']+/g, (_m, p) => `${p}[x]`],
  // Contact and network identity.
  // Bounded on purpose (RFC limits: 64 / 63 / a few labels): an open-ended run of letters was quadratic on long input.
  [EMAIL, "[mail]"],
  [/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, "[ip]"],
  [/(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])/gi, "[ip6]"],
  [/(?<![\w:])(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?(?![\w:])/gi, "[ip6]"],
  [/(?<![\w:])::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})(?![\w:])/gi, "[ip6]"],
  // Tunnels name the person's own machine.
  // Bounded like the email rule (63-char labels, a few of them): `(?:[a-z0-9-]+\.)+` was quadratic on "a.a.a.…".
  [TUNNEL, "[tunnel]"],
];

/** Cheap test that runs before the tunnel rule: without one of these names there is nothing to find. */
const TUNNEL_HINT = /trycloudflare|playit|ply\.gg|ngrok|duckdns|serveo|loca\.lt/i;

const URL_HOST = /\b((?:https?|wss?|tcp):\/\/)([^\s/:?#"'<>]+)/gi;

export function scrub(text: string): string {
  let out = text;
  for (const [re, to] of RULES) {
    if (re === EMAIL && !out.includes("@")) continue;
    if (re === TUNNEL && !TUNNEL_HINT.test(out)) continue;
    out = out.replace(re, to as string);
  }
  return out.replace(URL_HOST, (_m, scheme: string, host: string) => (host.startsWith("[") || PUBLIC_HOSTS.test(host) ? `${scheme}${host}` : `${scheme}[host]`));
}

/** Control characters out, except new lines and tabs; CR becomes nothing. */
export function stripControls(text: string): string {
  return text.replace(/\r/g, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u2028\u2029]/g, " ");
}

/** Keeps the end of a text (the end of a log is what matters) within `maxBytes` of UTF-8. */
export function keepTail(text: string, maxBytes: number): string {
  const enc = new TextEncoder();
  if (enc.encode(text).length <= maxBytes) return text;
  const mark = "[...recortado...]\n";
  const room = maxBytes - enc.encode(mark).length;
  let cut = text.length - Math.min(text.length, room);
  // Walk forward until what is left fits; a split surrogate pair is dropped with the cut.
  while (cut < text.length && enc.encode(text.slice(cut)).length > room) cut += Math.max(1, Math.ceil((enc.encode(text.slice(cut)).length - room) / 4));
  const tail = text.slice(cut).replace(/^[\udc00-\udfff]/, "");
  return mark + tail;
}
