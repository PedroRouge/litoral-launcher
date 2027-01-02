import type { CSSProperties } from "react";
import { useLauncher } from "../../hooks/useLauncher";
import { formatMods } from "../../lib/format";
import { tx, useLanguage } from "../../lib/language";
import type { Instance } from "../../lib/types";
import { isRust } from "../../lib/rust";
import { PlayIcon } from "./Icons";
import { Scene } from "./Scene";

export function InstanceCard({ inst, index = 0 }: { inst: Instance; index?: number }) {
  const { select, play, launch } = useLauncher();
  const { language } = useLanguage();
  const locked = launch.phase !== "idle";
  return (
    <div className="icard enter" style={{ "--i": index } as CSSProperties}>
      <button type="button" className="icard-hit" onClick={() => select(inst.id)} aria-label={tx(language, `Select ${inst.name}`, `Seleccionar ${inst.name}`)}>
        <div className="icard-art">
          <Scene scene={inst.scene} />
        </div>
        <div className="icard-body">
          <strong title={inst.name}>{inst.name}</strong>
          <span>v{inst.mcVersion}{isRust(inst) ? " \u00b7 Rust" : formatMods(inst.loader, inst.modCount, language) && ` \u00b7 ${formatMods(inst.loader, inst.modCount, language)}`}</span>
        </div>
      </button>
      <button
        type="button"
        className="icard-play"
        disabled={locked}
        aria-label={tx(language, `Play ${inst.name}`, `Jugar ${inst.name}`)}
        onClick={() => void play(inst.id)}
      >
        <PlayIcon width={14} height={14} />
      </button>
    </div>
  );
}
