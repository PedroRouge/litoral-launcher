import { useEffect } from "react";
import { Scene } from "./components/glass/Scene";
import { Sidebar } from "./components/glass/Sidebar";
import { UpdateNotice } from "./components/glass/UpdateNotice";
import { TitleBar } from "./components/glass/TitleBar";
import { Welcome } from "./components/glass/Welcome";
import { LauncherProvider, useLauncher } from "./hooks/useLauncher";
import { UpdaterProvider, useUpdater } from "./hooks/useUpdater";
import { isTauri } from "./lib/ipc";
import { LanguageProvider } from "./lib/language";
import { ConsoleView } from "./views/Console";
import { FriendsView } from "./views/Friends";
import { InstancesView } from "./views/Instances";
import { ModsView } from "./views/Mods";
import { PlayView } from "./views/Play";
import { ServersView } from "./views/Servers";
import { SettingsView } from "./views/Settings";

function Shell() {
  const { view, toast, accounts, litoral, useLitoral, chooseLitoral } = useLauncher();
  const { noticeVisible } = useUpdater();

  // A signed-in Litoral account that was never picked as the active one just becomes the active one.
  useEffect(() => {
    if (litoral && !useLitoral && !accounts.active) chooseLitoral(true);
  }, [litoral, useLitoral, accounts.active, chooseLitoral]);
  const needsAccount = !accounts.active && !useLitoral && !litoral;

  return (
    <div className="window">
      <div className="window-bg" aria-hidden="true">
        <Scene scene="atm" />
      </div>
      <TitleBar />
      {needsAccount ? <Welcome /> : <div className="window-body">
        <Sidebar />
        <main className="content" key={view} id="main" data-notice={noticeVisible || undefined}>
          {view === "play" && <PlayView />}
          {view === "instances" && <InstancesView />}
          {view === "mods" && <ModsView />}
          {view === "friends" && <FriendsView />}
          {view === "servers" && <ServersView />}
          {view === "settings" && <SettingsView />}
          {view === "console" && <ConsoleView />}
        </main>
      </div>}
      <UpdateNotice />
      {toast && (
        <div className="toast glass" data-tone={toast.tone} data-lift={noticeVisible || undefined} role={toast.tone === "err" ? "alert" : "status"}>
          {toast.text}
        </div>
      )}
    </div>
  );
}

export default function App() {
  useEffect(() => {
    document.documentElement.classList.toggle("tauri", isTauri());
  }, []);

  return (
    <div className="stage">
      <div className="stage-wall" aria-hidden="true">
        <Scene scene="atm" />
      </div>
      <LanguageProvider>
        <LauncherProvider>
          <UpdaterProvider>
            <Shell />
          </UpdaterProvider>
        </LauncherProvider>
      </LanguageProvider>
    </div>
  );
}
