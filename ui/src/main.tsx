import "@fontsource-variable/inter-tight";
import "@fontsource-variable/archivo/wdth.css";
import "@fontsource-variable/jetbrains-mono";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { htmlLang, initialLanguage } from "./lib/language";
import "./index.css";

const root = document.getElementById("root");
if (!root) throw new Error("#root not found");

// Set early so the first paint already knows it runs inside Tauri.
if ("__TAURI_INTERNALS__" in window || "__TAURI__" in window) {
  document.documentElement.classList.add("tauri");
}

// index.html ships the default language; correct it before the first paint so screen readers pick the right voice.
document.documentElement.lang = htmlLang(initialLanguage());

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
