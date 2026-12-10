/**
 * The daemon as a systemd user service on Linux: what launchd.ts is on macOS. The unit runs
 * `$PIER_HOME/runner/current/dist/pier.js daemon run`; its variables (PATH, PIER_HOME, those named at
 * install, a runner token when given) are in an environment file beside it, readable by its owner only,
 * since unit files are commonly readable by all.
 *
 * `KillMode=process`, as launchd does: stopping the service signals the daemon alone, which stops its
 * Runs itself, and leaves what `pier bg` started (each in a process group of its own) running across
 * restarts and upgrades. A Run the daemon could not stop is found by the next daemon's sweep.
 */

import { execFile } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { SERVICE_MARK, type ServiceManager, type ServiceSpec } from "./serviceManager.ts";

export const SYSTEMD_UNIT = "pier-daemon.service";

/** The environment file of a unit: beside it, `pier-daemon.env`. */
export const environmentFileOf = (unitPath: string): string => unitPath.replace(/\.service$/, ".env");

/** A word of a unit's command line: quoted, with systemd's specifiers (`%`) and variables (`$`) taken literally. */
const commandWord = (word: string): string =>
  `"${word.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;

/** A path in a setting that takes one, such as WorkingDirectory: specifiers taken literally. */
const settingPath = (path: string): string => path.replaceAll("%", "%%");

export function renderUnit(spec: ServiceSpec & { readonly environmentFile: string }): string {
  for (const path of [spec.pierHome, spec.environmentFile, spec.logFile]) {
    if (/[\n\r]/.test(path)) throw new Error(`A service cannot use a path with a line break: ${JSON.stringify(path)}`);
  }
  return `# ${SERVICE_MARK}
[Unit]
Description=Pier daemon: runs this computer's agents
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${settingPath(spec.pierHome)}
EnvironmentFile=${settingPath(spec.environmentFile)}
ExecStart=${[spec.node, spec.entry, "daemon", "run"].map(commandWord).join(" ")}
Restart=always
RestartSec=2
KillMode=process
TimeoutStopSec=30
OOMPolicy=continue
StandardOutput=append:${settingPath(spec.logFile)}
StandardError=append:${settingPath(spec.logFile)}

[Install]
WantedBy=default.target
`;
}

/** `NAME="value"` lines, as systemd's EnvironmentFile reads them: no expansion, backslash escapes inside quotes. */
export function renderEnvironmentFile(environment: Readonly<Record<string, string>>): string {
  return `# ${SERVICE_MARK}\n${Object.entries(environment)
    .map(([name, value]) => {
      if (/[\n\r]/.test(value)) throw new Error(`${name} holds a line break, which a service's environment file cannot keep.`);
      return `${name}="${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"\n`;
    })
    .join("")}`;
}

/** The variables an environment file this module wrote gives; lines it does not know are skipped. */
export function parseEnvironmentFile(text: string): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"$/.exec(line);
    if (match === null) continue;
    environment[match[1]!] = match[2]!.replace(/\\(.)/g, "$1");
  }
  return environment;
}

/** The program a unit runs: its ExecStart, read loosely; enough to say what is installed. */
export function unitProgram(unit: string): string[] {
  const line = /^ExecStart=[-@:+!]*(.*)$/m.exec(unit)?.[1] ?? "";
  const words: string[] = [];
  for (const [, quoted, bare] of line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)) {
    const word = quoted === undefined ? (bare ?? "") : quoted.replace(/\\(.)/g, "$1");
    words.push(word.replaceAll("%%", "%").replaceAll("$$", "$"));
  }
  return words;
}

const run = promisify(execFile);
const systemctl = (...args: string[]) => run("systemctl", ["--user", ...args]);

/** Where systemd looks for this user's units. */
export function userUnitPath(env: NodeJS.ProcessEnv = process.env): string {
  const config = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(config, "systemd", "user", SYSTEMD_UNIT);
}

export function systemSystemd(unitPath = userUnitPath()): ServiceManager {
  return {
    kind: "systemd",
    label: SYSTEMD_UNIT,
    path: unitPath,
    async bootstrap() {
      await systemctl("daemon-reload");
      await systemctl("enable", "--now", SYSTEMD_UNIT);
    },
    async bootout() {
      // Returns once the daemon has gone (or TimeoutStopSec killed it).
      await systemctl("disable", "--now", SYSTEMD_UNIT).catch(() => {});
    },
    async state() {
      let output: string;
      try {
        output = (await systemctl("show", SYSTEMD_UNIT, "--property=LoadState,ActiveState,MainPID")).stdout;
      } catch {
        return undefined;
      }
      const value = (name: string): string | undefined => new RegExp(`^${name}=(.*)$`, "m").exec(output)?.[1];
      if (value("LoadState") !== "loaded") return undefined;
      const pid = Number(value("MainPID"));
      return { running: value("ActiveState") === "active", pid: Number.isSafeInteger(pid) && pid > 0 ? pid : undefined };
    },
    async lint() {
      // systemd-analyze verify is not everywhere, and complains of things that do not matter here.
    },
    async unavailable() {
      try {
        await systemctl("show-environment");
        return undefined;
      } catch {
        return (
          "systemctl --user cannot reach this user's service manager: there is no systemd, or this shell has no user session " +
          "(as under su or sudo, where XDG_RUNTIME_DIR is not set). Log in as this user directly and run it again, or use " +
          "install --no-service and a supervisor of your own."
        );
      }
    },
    async caveats() {
      const user = userInfo().username;
      const linger = await run("loginctl", ["show-user", user, "--property=Linger", "--value"]).then(
        ({ stdout }) => stdout.trim(),
        () => undefined,
      );
      if (linger === "yes") return [];
      return [
        `Lingering is ${linger === undefined ? "not known to be on" : "off"} for ${user}: the daemon stops when you log out, and does not start when the computer does. ` +
          `To keep it running, enable it: sudo loginctl enable-linger ${user}`,
      ];
    },
  };
}
