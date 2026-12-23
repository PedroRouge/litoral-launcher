import type { InstallProgress, InstallStage } from "../../lib/types";

const STAGE_LABEL: Record<InstallStage, string> = {
  pack: "Downloading pack",
  instance: "Creating instance",
  mods: "Installing mods",
  overrides: "Applying overrides",
  update: "Updating",
  export: "Exporting",
  import: "Importing",
  done: "Finishing up",
};

const STEPS: Array<{ id: "pack" | "mods" | "overrides"; label: string }> = [
  { id: "pack", label: "Downloading pack" },
  { id: "mods", label: "Mods" },
  { id: "overrides", label: "Applying overrides" },
];

const ORDER: Record<InstallStage, number> = { pack: 0, instance: 0, mods: 1, overrides: 2, update: 1, export: 1, import: 1, done: 3 };

/** Global progress for a pack/mod install. The value is monotonic: the provider never lets it go back. */
export function InstallBar({ progress, steps = false, idleLabel = "Starting" }: { progress: InstallProgress | null; steps?: boolean; idleLabel?: string }) {
  const pct = Math.round((progress?.progress ?? 0) * 100);
  const label = progress ? STAGE_LABEL[progress.stage] : idleLabel;
  const at = progress ? ORDER[progress.stage] : -1;
  return (
    <div className="ibar" role="group" aria-label="Install progress">
      <div className="ibar-top">
        <b>{label}</b>
        <span>{pct}%</span>
      </div>
      <div
        className="ibar-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <i style={{ width: `${pct}%` }} />
      </div>
      <p className="ibar-msg">{progress?.message ?? "Preparing"}</p>
      <span className="sr-only" role="status">{label}</span>
      {steps && (
        <ol className="ibar-steps" aria-label="Install steps">
          {STEPS.map((s, i) => (
            <li key={s.id} data-state={at > i ? "done" : at === i ? "now" : "next"} aria-current={at === i ? "step" : undefined}>
              {s.label}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
