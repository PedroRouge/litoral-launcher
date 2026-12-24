/** What calls and voice channels accept as a WebRTC offer or answer. */
import { ApiError, parseUsername, readJson } from "./util";

/** An audio-only offer with its candidates is a few KB. */
const SDP_MAX = 12_000;

export async function readSignal(req: Request) {
  const body = await readJson(req, SDP_MAX + 2_000);
  const kind = body.kind === "offer" || body.kind === "answer" ? body.kind : null;
  const sdp = body.sdp;
  if (!kind || typeof sdp !== "string" || sdp.length > SDP_MAX || !sdp.startsWith("v=0")) throw new ApiError(400, "bad_signal", "That is not a valid call signal.");
  return { body, kind, sdp, to: parseUsername(body.to) };
}
