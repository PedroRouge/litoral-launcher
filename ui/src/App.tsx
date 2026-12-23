import { useEffect } from "react";
import { CallBar } from "./components/call/CallBar";
import { ChatScreen } from "./components/chat/ChatScreen";
import { Scene } from "./components/glass/Scene";
import { Sidebar } from "./components/glass/Sidebar";
import { UpdateNotice } from "./components/glass/UpdateNotice";
import { TitleBar } from "./components/glass/TitleBar";
import { Welcome } from "./components/glass/Welcome";
import { CallProvider } from "./hooks/useCall";
import { LauncherProvider, useLauncher } from "./hooks/useLauncher";
import { UpdaterProvider, useUpdater } from "./hooks/useUpdater";
import { ipc, isTauri, toAppError } from "./lib/ipc";
import { LanguageProvider, useLanguage } from "./lib/language";
import { ConsoleView } from "./views/Console";
import { FriendsView } from "./views/Friends";
import { InstancesView } from "./views/Instances";
import { ModsView } from "./views/Mods";
import { PlayView } from "./views/Play";
import { ServersView } from "./views/Servers";
import { SettingsView } from "./views/Settings";

function Shell() {
  const { view, toast, accounts, litoral, useLitoral, chooseLitoral, settings, notify } = useLauncher();
  const { language } = useLanguage();
  const { noticeVisible } = useUpdater();

  // A signed-in Litoral account that was never picked as the active one just becomes the active one.
  useEffect(() => {
    if (litoral && !useLitoral && !accounts.active) chooseLitoral(true);
  }, [litoral, useLitoral, accounts.active, chooseLitoral]);
  // The Rust side decides what closing the window does and which notifications to show.
  useEffect(() => {
    ipc.setBackgroundPrefs(settings.closeToTray, settings.serverNotifications, language)
      .catch((e) => notify(toAppError(e).message, "err"));
  }, [settings.closeToTray, settings.serverNotifications, language, notify]);
  const needsAccount = !accounts.active && !useLitoral && !litoral;

  return (
    <div className="window">
      <div className="window-bg" aria-hidden="true">
        <Scene scene="atm" />
      </div>
      <TitleBar />
      <CallBar />
      {needsAccount ? <Welcome /> : view === "chat" && litoral ? <ChatScreen /> : <div className="window-body">
        <Sidebar />
        <main className="content" key={view} id="main" data-notice={noticeVisible || undefined}>
          {view === "play" && <PlayView />}
          {view === "instances" && <InstancesView />}
          {view === "mods" && <ModsView />}
          {(view === "friends" || view === "chat") && <FriendsView />}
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
          <CallProvider>
            <UpdaterProvider>
              <Shell />
            </UpdaterProvider>
          </CallProvider>
        </LauncherProvider>
      </LanguageProvider>
    </div>
  );
}
