import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/ibm-plex-sans/wght.css";
import "@fontsource-variable/ibm-plex-sans/wght-italic.css";
import "@fontsource-variable/source-serif-4/wght.css";
import "@fontsource-variable/source-serif-4/wght-italic.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";

import { App } from "./App.tsx";
import "./index.css";
import { installPreloadErrorRecovery, registerServiceWorker } from "./pwa/serviceWorker.ts";
import { installVisualViewportSync } from "./pwa/viewport.ts";

installVisualViewportSync();
installPreloadErrorRecovery();
if (!import.meta.env.DEV) {
  registerServiceWorker();
}

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element.");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
