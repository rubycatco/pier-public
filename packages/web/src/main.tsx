import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource/dm-mono/400.css";
import "@fontsource/dm-mono/500.css";

import { App } from "./App.tsx";
import { installAppearance } from "./appearance.ts";
import "./index.css";
import "./pixel/theme.css";
import { installPreloadErrorRecovery, registerServiceWorker, stripNetworkShellParam } from "./pwa/serviceWorker.ts";
import { installVisualViewportSync } from "./pwa/viewport.ts";

installAppearance();
stripNetworkShellParam();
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
