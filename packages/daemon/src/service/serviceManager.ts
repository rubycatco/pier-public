/**
 * The service that keeps the daemon running: a launchd agent on macOS (launchd.ts), a systemd user
 * service on Linux (systemd.ts). `pier daemon install`, `upgrade`, `uninstall`, `status` and `doctor`
 * go through this, so they read the same on both.
 */

/** In every service file `pier daemon install` writes: one without it came from elsewhere, such as the script for checkouts. */
export const SERVICE_MARK = "Written by pier daemon install.";

export interface ServiceSpec {
  /** The node binary that runs the daemon. */
  readonly node: string;
  /** The CLI to start, through the `current` link. */
  readonly entry: string;
  readonly pierHome: string;
  /** Every variable the daemon is given, PATH and PIER_HOME included. */
  readonly environment: Readonly<Record<string, string>>;
  readonly logFile: string;
}

/** What install, upgrade, uninstall and status need of the service manager; tests give a fake. */
export interface ServiceManager {
  readonly kind: "launchd" | "systemd";
  /** The service's name, as its manager knows it. */
  readonly label: string;
  /** The file that defines it: `~/Library/LaunchAgents/<label>.plist`, or `~/.config/systemd/user/pier-daemon.service`. */
  readonly path: string;
  /** Loads the service and starts it, now and at every login (or boot, with lingering). */
  bootstrap(): Promise<void>;
  /** Stops the service and unloads it, returning once the daemon has gone; nothing when it is not loaded. */
  bootout(): Promise<void>;
  /** The service as its manager has it, or undefined when it is not loaded. */
  state(): Promise<{ readonly running: boolean; readonly pid: number | undefined } | undefined>;
  /** Checks the file's syntax. */
  lint(): Promise<void>;
  /** Why no service can be set up from here, such as no systemd user session; undefined when it can. */
  unavailable(): Promise<string | undefined>;
  /** What the person should know once it is installed, such as lingering being off. */
  caveats(): Promise<string[]>;
}

/** A service as its file has it. */
export interface InstalledService {
  /** Written by `pier daemon install`. */
  readonly ours: boolean;
  /** The program it runs. */
  readonly program: readonly string[];
  /** The variables it gives that program. */
  readonly environment: Readonly<Record<string, string>>;
}
