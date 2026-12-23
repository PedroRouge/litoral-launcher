import { useLauncher } from "../../hooks/useLauncher";
import { tx, useLanguage } from "../../lib/language";

/** Name, percentage and bar of the install running in the background. */
export function DownloadStatus({ title }: { title?: string }) {
  const { job, install } = useLauncher();
  const { language } = useLanguage();
  if (!job) return null;
  const pct = Math.round((install?.progress ?? 0) * 100);
  const label = title ?? tx(language, `Downloading ${job.title}`, `Descargando ${job.title}`);
  return (
    <span className="dl">
      <span className="dl-top">
        <span className="dl-name" title={label}>{label}</span>
        <b>{pct}%</b>
      </span>
      <span className="dl-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <i style={{ width: `${pct}%` }} />
      </span>
    </span>
  );
}
