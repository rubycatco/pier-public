import { existsSync } from "node:fs";

// CI installs WebKit and must fail if it is missing. Local runs can omit the browser.
export const hasWebKit = process.env.CI === "true" || existsSync((await import("playwright")).webkit.executablePath());
