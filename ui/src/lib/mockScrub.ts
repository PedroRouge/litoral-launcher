/**
 * What the real backend removes before a report is shown (`launcher-core` redact), for the mock preview:
 * account and instance names, user folders in paths, emails, IPs and tokens become markers. Returns the text and
 * how many things were changed, so the counter is the real one.
 */
export interface Scrubbed { text: string; count: number }

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function scrub(text: string, names: string[] = []): Scrubbed {
  let count = 0;
  let out = text;
  const swap = (re: RegExp, to: string | ((m: string, ...g: string[]) => string)) => {
    out = out.replace(re, (...args) => {
      count++;
      return typeof to === "string" ? to : to(args[0] as string, ...(args.slice(1) as string[]));
    });
  };
  // Names first (longest first), so "Prominence II" goes before "II".
  for (const n of [...new Set(names.map((x) => x.trim()).filter((x) => x.length >= 3))].sort((a, b) => b.length - a.length)) {
    swap(new RegExp(`(?<![\\w])${escape(n)}(?![\\w])`, "gi"), "<name>");
  }
  swap(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g, "<token>");
  swap(/\b(Bearer|token=|access_token=|accessToken[=:]\s*)\s*[\w.~+/-]{12,}/gi, (_m, k) => `${k} <token>`);
  swap(/\b[0-9a-f]{32,}\b/gi, "<hex>");
  swap(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>");
  swap(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (m) => (/^(0|127)\./.test(m) ? m : "<ip>"));
  swap(/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/gi, "<ip>");
  swap(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>");
  return { text: folders(out, (n) => { count += n; }), count };
}

function folders(text: string, add: (n: number) => void): string {
  let out = text;
  let n = 0;
  out = out.replace(/([A-Za-z]:\\(?:Users|Documents and Settings)\\)(?!<user>)[^\\\s"']+/g, (_m, p: string) => { n++; return `${p}<user>`; });
  out = out.replace(/(\/(?:home|Users)\/)(?!<user>)[^/\s"']+/g, (_m, p: string) => { n++; return `${p}<user>`; });
  out = out.replace(/\/root\//g, () => { n++; return "/<user>/"; });
  add(n);
  return out;
}
