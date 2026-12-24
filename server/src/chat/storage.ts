/** Supabase Storage over its REST API. Only the Worker holds the service key; launchers never talk to Supabase. */
import { ApiError, type Env } from "../util";
import { FILE_TYPES, MAX_FILE_BYTES } from "./filetypes";

export const BUCKET = "chat-files";
/** Pieces of shared Minecraft servers, waiting to be downloaded. */
export const WORLDS_BUCKET = "shared-worlds";
const WORLD_OBJECT_LIMIT = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

export const filesEnabled = (env: Env): boolean => !!(env.SUPABASE_URL && env.SUPABASE_SERVICE_KEY);

/** `sb_secret_…` keys go only in `apikey`; a legacy `service_role` key is a JWT and is also a bearer token. */
export function authHeaders(key: string): Record<string, string> {
  return key.startsWith("eyJ") ? { apikey: key, authorization: `Bearer ${key}` } : { apikey: key };
}

const failed = () => new ApiError(502, "storage_failed", "The file service did not answer. Try again in a moment.");

/** One retry for network errors and 5xx; every call here is safe to repeat. */
async function call(env: Env, method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}): Promise<Response> {
  const url = `${env.SUPABASE_URL!.replace(/\/+$/, "")}/storage/v1${path}`;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { method, body, headers: { ...authHeaders(env.SUPABASE_SERVICE_KEY!), ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status < 500 || attempt > 0) return res;
    } catch (e) {
      if (attempt > 0) {
        console.error("storage unreachable", e);
        throw failed();
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** The bucket is private: no public URL exists, every read goes through `GET /v1/files/:id`. */
async function createBucket(env: Env, bucket: string): Promise<void> {
  const limits = bucket === BUCKET ? { file_size_limit: MAX_FILE_BYTES, allowed_mime_types: FILE_TYPES.map((t) => t.mime) } : { file_size_limit: WORLD_OBJECT_LIMIT, allowed_mime_types: ["application/octet-stream"] };
  const res = await call(env, "POST", "/bucket", JSON.stringify({ id: bucket, name: bucket, public: false, ...limits }), { "content-type": "application/json" });
  if (res.ok) return;
  const text = await res.text();
  if (res.status !== 409 && !/already exists|duplicate/i.test(text)) {
    console.error("could not create the bucket", res.status, text);
    throw failed();
  }
}

export async function putObject(env: Env, path: string, bytes: Uint8Array, mime: string, bucket = BUCKET): Promise<void> {
  const put = () => call(env, "POST", `/object/${bucket}/${path}`, bytes, { "content-type": mime, "x-upsert": "true" });
  let res = await put();
  if (!res.ok) {
    const text = await res.text();
    if (!/bucket not found/i.test(text)) {
      console.error("upload refused", res.status, text);
      throw failed();
    }
    await createBucket(env, bucket);
    res = await put();
    if (!res.ok) {
      console.error("upload refused", res.status, await res.text());
      throw failed();
    }
  }
}

export async function getObject(env: Env, path: string, bucket = BUCKET): Promise<Response> {
  const res = await call(env, "GET", `/object/authenticated/${bucket}/${path}`);
  if (res.ok) return res;
  const text = await res.text();
  if (res.status === 404 || /not.?found/i.test(text)) throw new ApiError(404, "file_gone", "That file is no longer available.");
  console.error("download refused", res.status, text);
  throw failed();
}

export async function removeObjects(env: Env, paths: string[], bucket = BUCKET): Promise<void> {
  if (!paths.length) return;
  const res = await call(env, "DELETE", `/object/${bucket}`, JSON.stringify({ prefixes: paths }), { "content-type": "application/json" });
  if (!res.ok) {
    console.error("delete refused", res.status, await res.text());
    throw failed();
  }
}
