import { lazy, Suspense, useEffect } from "react";
import { CallBar } from "./components/call/CallBar";
import { InviteHost } from "./components/invite/InviteHost";
import { VoiceBar } from "./components/call/VoiceBar";
import { FeatureOff } from "./components/glass/FeatureOff";
import { Scene } from "./components/glass/Scene";
import { ServerNotices } from "./components/glass/ServerNotices";
import { Sidebar } from "./components/glass/Sidebar";
import { UpdateNotice } from "./components/glass/UpdateNotice";
import { TitleBar } from "./components/glass/TitleBar";
import { Welcome } from "./components/glass/Welcome";
import { CallProvider } from "./hooks/useCall";
import { LauncherProvider, useLauncher } from "./hooks/useLauncher";
import { useServerState } from "./hooks/useServer";
import { useSleep } from "./hooks/useSleep";
import { UpdaterProvider, useUpdater } from "./hooks/useUpdater";
import { ipc, isTauri, toAppError } from "./lib/ipc";
import { LanguageProvider, tx, useLanguage } from "./lib/language";
import { featureOn } from "./lib/server";
import { NewsView } from "./views/News";
import { PlayView } from "./views/Play";

// Screens other than Play are loaded when first opened.
const ChatScreen = lazy(() => import("./components/chat/ChatScreen").then((m) => ({ default: m.ChatScreen })));
const CommunityScreen = lazy(() => import("./components/community/CommunityScreen").then((m) => ({ default: m.CommunityScreen })));
const ConsoleView = lazy(() => import("./views/Console").then((m) => ({ default: m.ConsoleView })));
const FriendsView = lazy(() => import("./views/Friends").then((m) => ({ default: m.FriendsView })));
const InstancesView = lazy(() => import("./views/Instances").then((m) => ({ default: m.InstancesView })));
const ModsView = lazy(() => import("./views/Mods").then((m) => ({ default: m.ModsView })));
const ServersView = lazy(() => import("./views/Servers").then((m) => ({ default: m.ServersView })));
const SettingsView = lazy(() => import("./views/Settings").then((m) => ({ default: m.SettingsView })));

/** Communities belong to the Litoral account, so signed out there is only the way in. */
function CommunitiesSignedOut() {
  const { language } = useLanguage();
  return (
    <div className="state-err">
      <p>{tx(language, "Sign in with your Litoral account (bottom left) to use communities.", "Iniciá sesión con tu cuenta Litoral (abajo a la izquierda) para usar las comunidades.")}</p>
    </div>
  );
}

function Shell() {
  const { view, toast, accounts, litoral, useLitoral, chooseLitoral, settings, notify, dismissToast, holdToast } = useLauncher();
  const { language } = useLanguage();
  const { noticeVisible } = useUpdater();
  const { status } = useServerState();
  const communitiesOn = featureOn(status, "communities");
  useSleep();

  // A signed-in Litoral account that was never picked as the active one just becomes the active one.
  useEffect(() => {
    if (litoral && !useLitoral && !accounts.active) chooseLitoral(true);
  }, [litoral, useLitoral, accounts.active, chooseLitoral]);
  // The Rust side decides what closing the window does and which notifications to show.
  useEffect(() => {
    ipc.setBackgroundPrefs(settings.closeToTray, settings.serverNotifications, language)
      .catch((e) => notify(toAppError(e).message, "err"));
  }, [settings.closeToTray, settings.serverNotifications, language, notify]);
  // Esc closes the toast, as the close button does (a toast is not reachable by Tab from everywhere).
  const hasToast = toast !== null;
  useEffect(() => {
    if (!hasToast) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) dismissToast(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasToast, dismissToast]);
  const needsAccount = !accounts.active && !useLitoral && !litoral;

  return (
    <div className="window">
      <div className="window-bg" aria-hidden="true">
        <Scene scene="atm" />
      </div>
      <TitleBar />
      <CallBar />
      <VoiceBar />
      <ServerNotices />
      <InviteHost />
      {needsAccount ? <Welcome /> : view === "chat" && litoral ? <Suspense><ChatScreen /></Suspense> : view === "communities" && litoral && communitiesOn ? <Suspense><CommunityScreen /></Suspense> : <div className="window-body">
        <Sidebar />
        <main className="content" key={view} id="main" data-notice={noticeVisible || undefined}>
          <Suspense>
          {view === "news" && <NewsView />}
          {view === "play" && <PlayView />}
          {view === "instances" && <InstancesView />}
          {view === "mods" && <ModsView />}
          {(view === "friends" || view === "chat") && <FriendsView />}
          {view === "servers" && <ServersView />}
          {view === "communities" && (communitiesOn ? <CommunitiesSignedOut /> : <FeatureOff />)}
          {view === "settings" && <SettingsView />}
          {view === "console" && <ConsoleView />}
          </Suspense>
        </main>
      </div>}
      {/* One column, so a toast and the update card never cover each other. */}
      <div className="corner">
        {toast && (
          <div
            className="toast glass"
            data-tone={toast.tone}
            role={toast.tone === "err" ? "alert" : "status"}
            onPointerEnter={() => holdToast(true)}
            onPointerLeave={() => holdToast(false)}
            onFocus={() => holdToast(true)}
            onBlur={() => holdToast(false)}
          >
            <span>{toast.text}</span>
            <button type="button" className="toast-x" aria-label={tx(language, "Dismiss message", "Cerrar mensaje")} onClick={dismissToast}>
              <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m3 3 6 6M9 3 3 9" /></svg>
            </button>
          </div>
        )}
        <UpdateNotice />
      </div>
    </div>
  );
}

export default function App() {
  useEffect(() => {
    document.documentElement.classList.toggle("tauri", isTauri());
  }, []);

  return (
    <div className="stage">
      {!isTauri() && (
        <div className="stage-wall" aria-hidden="true">
          <Scene scene="atm" />
        </div>
      )}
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
