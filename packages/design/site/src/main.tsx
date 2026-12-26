/** The public page of Pier's design (T-1974). It is made of the package, and shows the same samples as `kit.html`. */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { KitProvider } from "@pier/design/kit";

import { installAppearance } from "./pier.ts";
import { Showcase } from "./Showcase.tsx";
import "./site.css";

installAppearance();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <KitProvider><Showcase /></KitProvider>
  </StrictMode>,
);
