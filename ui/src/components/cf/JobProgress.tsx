import { useLauncher } from "../../hooks/useLauncher";
import { tx, useLanguage } from "../../lib/language";
import { DownloadControls } from "../glass/DownloadStatus";
import { InstallBar } from "./InstallBar";

/** Inside an install dialog: the progress of its own download, or its place in the queue. */
export function JobProgress({ title, steps = false, what }: { title: string; steps?: boolean; what?: "download" | "import" }) {
  const { job, install, queued } = useLauncher();
  const { language } = useLanguage();
  const t = (en: string, es: string) => tx(language, en, es);
  if (job && job.title === title) {
    return (
      <>
        <InstallBar progress={install} steps={steps} />
        <DownloadControls what={what} />
      </>
    );
  }
  const position = queued.findIndex((q) => q.title === title) + 1;
  return (
    <p className="field-hint" role="status">
      {position > 0
        ? t(`In the queue, position ${position}. It starts on its own.`, `En la cola, posición ${position}. Empieza sola.`)
        : t("Finishing up", "Terminando")}
    </p>
  );
}
