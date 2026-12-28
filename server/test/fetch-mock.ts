import { vi } from "vitest";

// Minimal stand-in for the `fetchMock` of @cloudflare/vitest-pool-workers <= 0.8 (undici's MockAgent), which the
// pool no longer ships. The Worker runs in the same isolate as the tests, so replacing globalThis.fetch is enough.
// It supports exactly what the tests use: get(origin).intercept({ method, path }).reply(status, body | fn).times(n).persist().

type PathMatcher = string | RegExp;
interface ReplyOptions { headers: Record<string, string>; body: unknown; path: string; method: string }
type Reply = string | ((o: ReplyOptions) => string);

class Interceptor {
  remaining = 1;
  persistent = false;
  status = 200;
  reply_: Reply = "";
  constructor(readonly origin: string, readonly method: string, readonly path: PathMatcher) {}
  reply(status: number, body: Reply = "") { this.status = status; this.reply_ = body; return this; }
  times(n: number) { this.remaining = n; return this; }
  persist() { this.persistent = true; return this; }
  matches(origin: string, method: string, pathAndQuery: string) {
    if (origin !== this.origin || method !== this.method) return false;
    return typeof this.path === "string" ? this.path === pathAndQuery : this.path.test(pathAndQuery);
  }
}

let interceptors: Interceptor[] = [];
let spy: ReturnType<typeof vi.spyOn> | undefined;

async function handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const found = interceptors.find((i) => (i.persistent || i.remaining > 0) && i.matches(url.origin, req.method, url.pathname + url.search));
  if (!found) throw new TypeError(`fetchMock: no interceptor for ${req.method} ${url.origin}${url.pathname}${url.search}`);
  if (!found.persistent && --found.remaining <= 0) interceptors = interceptors.filter((i) => i !== found);
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => { headers[k] = v; });
  const body = req.body ? await req.text() : undefined;
  const text = typeof found.reply_ === "function" ? found.reply_({ headers, body, path: url.pathname + url.search, method: req.method }) : found.reply_;
  return new Response(found.status === 204 || found.status === 304 ? null : text, { status: found.status });
}

export const fetchMock = {
  activate() { interceptors = []; spy?.mockRestore(); spy = vi.spyOn(globalThis, "fetch").mockImplementation(handle as typeof fetch); },
  disableNetConnect() { /* every request that matches no interceptor already fails */ },
  get(origin: string) {
    return { intercept: (o: { method: string; path: PathMatcher }) => {
      const i = new Interceptor(origin, o.method.toUpperCase(), o.path);
      interceptors.push(i);
      return i;
    } };
  },
  assertNoPendingInterceptors() {
    const pending = interceptors.filter((i) => !i.persistent && i.remaining > 0);
    interceptors = interceptors.filter((i) => i.persistent);
    if (pending.length) throw new Error(`fetchMock: ${pending.length} interceptor(s) never used: ${pending.map((i) => `${i.method} ${i.path}`).join(", ")}`);
  },
};
