/**
 * The daemon as a launchd agent on macOS: it starts at login, and launchd starts it again
 * whenever it exits. What `deploy/launchd/pier-daemon.sh` does for a checkout, for the package.
 *
 * The plist runs `$PIER_HOME/runner/current/dist/pier.js daemon run` with the PATH of the shell
 * that installed it, because launchd's own reaches neither node nor the agents' runtimes, and
 * with the variables named at install. The runner token, when given, is kept in the plist,
 * readable by its owner only.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export const LAUNCHD_LABEL = "com.rubycatco.pier.daemon";

/** In every plist `pier daemon install` writes: one without it came from elsewhere, such as the script for checkouts. */
export const PLIST_MARK = "Written by pier daemon install.";

export interface PlistSpec {
  readonly label: string;
  /** The node binary that runs the daemon. */
  readonly node: string;
  /** The CLI to start, through the `current` link. */
  readonly entry: string;
  readonly pierHome: string;
  /** Every variable the daemon is given, PATH and PIER_HOME included. */
  readonly environment: Readonly<Record<string, string>>;
  readonly logFile: string;
}

const xml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const string = (text: string): string => `<string>${xml(text)}</string>`;

export function renderPlist(spec: PlistSpec): string {
  const environment = Object.entries(spec.environment)
    .map(([name, value]) => `    <key>${xml(name)}</key>${string(value)}\n`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${PLIST_MARK} -->
<plist version="1.0">
<dict>
  <key>Label</key>${string(spec.label)}
  <key>ProgramArguments</key>
  <array>
    ${string(spec.node)}
    ${string(spec.entry)}
    <string>daemon</string>
    <string>run</string>
  </array>
  <key>WorkingDirectory</key>${string(spec.pierHome)}
  <key>EnvironmentVariables</key>
  <dict>
${environment}  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key>${string(spec.logFile)}
  <key>StandardErrorPath</key>${string(spec.logFile)}
</dict>
</plist>
`;
}

/** What install, uninstall and status need of launchd; tests give a fake. */
export interface Launchd {
  /** Where the plist goes: `~/Library/LaunchAgents/<label>.plist`. */
  readonly plistPath: string;
  /** Loads the plist: the daemon starts. */
  bootstrap(): Promise<void>;
  /** Unloads the service, stopping the daemon; nothing when it is not loaded. */
  bootout(): Promise<void>;
  /** The service as launchd has it, or undefined when it is not loaded. */
  state(): Promise<{ readonly running: boolean; readonly pid: number | undefined } | undefined>;
  /** Checks the plist's syntax. */
  lint(): Promise<void>;
}

const run = promisify(execFile);

export function systemLaunchd(label = LAUNCHD_LABEL): Launchd {
  const domain = `gui/${process.getuid?.() ?? 0}`;
  const service = `${domain}/${label}`;
  const plistPath = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
  return {
    plistPath,
    async bootstrap() {
      await run("launchctl", ["bootstrap", domain, plistPath]);
    },
    async bootout() {
      await run("launchctl", ["bootout", service]).catch(() => {});
    },
    async state() {
      let output: string;
      try {
        output = (await run("launchctl", ["print", service])).stdout;
      } catch {
        return undefined;
      }
      const pid = /^\s*pid = (\d+)$/m.exec(output)?.[1];
      return { running: /^\s*state = running$/m.test(output), pid: pid === undefined ? undefined : Number(pid) };
    },
    async lint() {
      await run("plutil", ["-lint", plistPath]);
    },
  };
}

/** The plist that is there, or undefined. */
export async function readPlist(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The program a plist runs: its ProgramArguments, read loosely; enough to say what is installed. */
export function plistProgram(plist: string): string[] {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? "";
  return [...array.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(([, text]) =>
    (text ?? "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"),
  );
}

const unescape = (text: string): string => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/** The variables a plist gives its program, as written; empty when it gives none. */
export function plistEnvironment(plist: string): Record<string, string> {
  const dict = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1] ?? "";
  return Object.fromEntries([...dict.matchAll(/<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)].map(([, name, value]) => [unescape(name ?? ""), unescape(value ?? "")]));
}
