/**
 * Installing Pier's CLI on a computer from the web page: the file the browser saves and the one command
 * that installs it, logs the computer in, and installs the daemon as a service. Both come from the same
 * manifest the download was checked against, so the command names the file that was saved.
 */

import { INSTALL_SCRIPT_PATH, type RunnerPackageMetadata } from "@pier/shared/protocol";

/** Where browsers save downloads unless told otherwise; the page says to change it when it differs. */
export const DOWNLOADS_FOLDER = "~/Downloads";

export function cliFileName(target: Pick<RunnerPackageMetadata, "version">): string {
  return `pier-${target.version}.tgz`;
}

/**
 * `npm install --global` of the saved file, `pier daemon login` to this server (which waits for the approval),
 * then `pier daemon install`. Each step runs only when the one before it succeeded.
 */
export function cliInstallCommand(target: Pick<RunnerPackageMetadata, "version">, serverUrl: string): string {
  return [
    `npm install --global ${DOWNLOADS_FOLDER}/${shellWord(cliFileName(target))}`,
    `PIER_URL=${shellWord(serverUrl)} pier daemon login`,
    "pier daemon install",
  ].join(" && ");
}

/**
 * The one command that adds a computer, on macOS and Linux, for a package that supports it (`installScript`): fetches
 * this server's install script and names this server to it, as the address the owner opened.
 */
export function installScriptCommand(serverOrigin: string): string {
  return `curl -fsSL ${shellWord(`${serverOrigin}${INSTALL_SCRIPT_PATH}`)} | sh -s -- ${shellWord(serverOrigin)}`;
}

/** One shell word: plain ones as they are, anything else single-quoted. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}
