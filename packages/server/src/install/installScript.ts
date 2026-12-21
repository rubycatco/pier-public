/**
 * `GET /install.sh`: the script that adds a computer in one command (install.sh beside this file), with the runner
 * package this server offers written in. It holds no secret, and nothing of the request: the server it pairs with
 * is the one named on its command line, which the web page writes from the address the owner opened.
 */

import { readFileSync } from "node:fs";

import type { Hono } from "hono";

import { INSTALL_SCRIPT_PATH } from "@pier/shared/protocol";

import type { RunnerPackage } from "../http/runnerPackage.ts";

const TEMPLATE = readFileSync(new URL("./install.sh", import.meta.url), "utf8");

/** Why the script cannot install from this server, or undefined when it can. Said by the script before it changes anything. */
export function installUnavailable(target: RunnerPackage | undefined): string | undefined {
  if (target === undefined) {
    return (
      "This Pier server offers no runner package. Build its image with docker compose up --build, which adds one, or run the daemon " +
      "from a copy of the Pier repository: see Running a computer from a checkout, in its computers.md."
    );
  }
  if (!target.metadata.installScript) {
    return (
      `This Pier server offers runner package ${target.metadata.version}, which this script cannot install. ` +
      "Install it by hand, as Computers, Add a computer shows."
    );
  }
  return undefined;
}

/** The script, with the package written in. */
export function renderInstallScript(target: RunnerPackage | undefined): string {
  const unavailable = installUnavailable(target);
  const values = {
    PACKAGE_VERSION: unavailable === undefined ? target!.metadata.version : "none",
    PACKAGE_SHA256: unavailable === undefined ? target!.metadata.sha256 : "none",
    UNAVAILABLE: unavailable ?? "",
  };
  // Each goes between single quotes in the script: nothing that could end them, or start a line of its own.
  for (const [name, value] of Object.entries(values)) {
    if (!/^[\w .,:+-]*$/.test(value)) throw new Error(`${name} cannot go into the install script: ${JSON.stringify(value)}`);
  }
  return TEMPLATE.replace(/\{\{(PACKAGE_VERSION|PACKAGE_SHA256|UNAVAILABLE)\}\}/g, (_, name: keyof typeof values) => values[name]);
}

/** Serves the script to anyone: it is what a computer with no token yet fetches first. */
export function serveInstallScript<E extends object>(app: Hono<E>, target: RunnerPackage | undefined): void {
  const script = renderInstallScript(target);
  app.get(INSTALL_SCRIPT_PATH, (c) => {
    c.header("Content-Type", "text/plain; charset=utf-8");
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(script);
  });
}
