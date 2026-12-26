/**
 * The UI Kit's samples (T-1250, D-239), for whoever builds a page: `pnpm --filter @pier/web dev`, then open `/kit.html`.
 * Without `?frame` the page shows the samples in frames, light and dark, at the chosen width; with it, the samples
 * themselves. Nothing of the app imports this directory, and `vite build` leaves `kit.html` out
 * (`tests/uiKitSamples.test.ts`, `tests/webBundleBudget.test.ts`).
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { KitProvider } from "@pier/design/kit";

import { installAppearance } from "../appearance.ts";
import "../index.css";
import "@pier/design/portraits.css";
import "@pier/design/theme.css";
import "@pier/design/brand.css";
import "../pixel/theme.css";
import { KitFrames } from "./KitFrames.tsx";
import { KitSamples } from "./KitSamples.tsx";

const frame = new URLSearchParams(location.search).get("frame");
installAppearance(frame === "dark" || frame === "light" ? frame : "system");

const root = document.getElementById("root");
if (root === null) throw new Error("kit.html has no #root element.");

createRoot(root).render(
  <StrictMode>
    <KitProvider>{frame !== null ? <KitSamples /> : <KitFrames />}</KitProvider>
  </StrictMode>,
);
