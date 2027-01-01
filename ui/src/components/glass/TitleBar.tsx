import { isTauri } from "../../lib/ipc";
import { tx, useLanguage } from "../../lib/language";

async function win(action: "close" | "minimize" | "toggleMaximize"): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  if (action === "close") await w.close();
  else if (action === "minimize") await w.minimize();
  else await w.toggleMaximize();
}

export function TitleBar() {
  const { language } = useLanguage();
  return (
    <header className="titlebar" data-tauri-drag-region onDoubleClick={() => void win("toggleMaximize")}>
      <div className="lights" onDoubleClick={(e) => e.stopPropagation()}>
        <button type="button" className="light light-close" aria-label={tx(language, "Close window", "Cerrar ventana")} onClick={() => void win("close")}>
          <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m3.6 3.6 4.8 4.8M8.4 3.6 3.6 8.4" /></svg>
        </button>
        <button type="button" className="light light-min" aria-label={tx(language, "Minimize window", "Minimizar ventana")} onClick={() => void win("minimize")}>
          <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 6h6" /></svg>
        </button>
        <button type="button" className="light light-max" aria-label={tx(language, "Maximize window", "Maximizar ventana")} onClick={() => void win("toggleMaximize")}>
          <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4 8V4h4M8 4 4 8" /></svg>
        </button>
      </div>
      <div className="titlebar-title" aria-hidden="true">
        <img src="/mark.svg" alt="" width={15} height={17} />
        <span>Litoral Launcher</span>
      </div>
    </header>
  );
}
