import type { SceneId } from "../../lib/types";

/**
 * The blocky landscapes, as static SVG images: one DOM node each instead of hundreds of shapes.
 * They are drawn in `ui/scripts/scenes/draw.tsx`; after changing it run `npm run scenes`.
 */
const SCENES: readonly SceneId[] = ["atm", "forest", "castle", "gear", "plain"];

export function Scene({ scene, className }: { scene: SceneId; className?: string }) {
  return (
    <img
      className={className ? `scene ${className}` : "scene"}
      src={`/art/${SCENES.includes(scene) ? scene : "plain"}.svg`}
      alt=""
      aria-hidden="true"
      draggable={false}
      decoding="async"
    />
  );
}
