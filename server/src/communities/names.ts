import { stripControls } from "../chat/common";
import { ApiError } from "../util";
import { LIMITS } from "./access";

const bad = (message: string) => new ApiError(400, "bad_name", message);

export function communityName(v: unknown): string {
  const name = typeof v === "string" ? stripControls(v).replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim() : "";
  if (!name || name.length > LIMITS.communityName) throw bad(`Community names have 1-${LIMITS.communityName} characters.`);
  return name;
}

/** Lower case with dashes, like a `#channel`. */
export function channelName(v: unknown): string {
  const name = typeof v === "string" ? v.trim().toLowerCase().replace(/^#+/, "").replace(/\s+/g, "-") : "";
  if (name.length > LIMITS.channelName || !/^[\p{Ll}\p{N}_-]+$/u.test(name)) throw bad(`Channel names have 1-${LIMITS.channelName} letters, numbers or dashes.`);
  return name;
}
