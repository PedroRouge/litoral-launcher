import { useState } from "react";

/** Project art with a lettered tile when the image is missing or fails to load. */
export function ProjectLogo({ url, name, size = 48 }: { url: string | null; name: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  const letter = name.trim().charAt(0).toUpperCase() || "?";
  const style = { width: size, height: size, fontSize: Math.round(size * 0.42) };
  if (!url || failed) {
    return <span className="plogo plogo-fallback" style={style} aria-hidden="true">{letter}</span>;
  }
  return (
    <img
      className="plogo"
      style={style}
      src={url}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}
