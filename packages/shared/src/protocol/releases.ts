/** Anonymous GET /api/version. Source checkouts can lack any of the build fields. */
export interface DiscoveryResponse {
  product: "pier";
  api_majors: number[];
  capabilities: string[];
  version?: string | undefined;
  commit?: string | undefined;
  built_at?: string | undefined;
}

/** Authenticated GET /api/changelog, newest pull requests first. */
export interface ChangelogResponse {
  commit?: string | undefined;
  continuous: boolean;
  entries: { pr: number; text: string; audience?: "agent" | undefined }[];
}

/** `POST /local/version`, from a Run: what the daemon that runs it is. */
export const LOCAL_VERSION_PATH = "/local/version";

/** A build of Pier's command or daemon: its version, and the full commit it was built from when known. */
export interface BuildVersion {
  version: string;
  sha?: string | undefined;
}

/** What `pier --version --json` prints. A part that cannot be told now is null. */
export interface VersionReport {
  cli: BuildVersion & { from_checkout: boolean };
  daemon:
    | (BuildVersion & {
        /** In a Run: its own daemon said so. Otherwise: as this machine's runner last reported to the server. */
        source: "run" | "server";
        /** For `source: "server"`: whether the daemon is connected now, and when it last connected. */
        online?: boolean | undefined;
        connected_at?: string | null | undefined;
      })
    | null;
  server: DiscoveryResponse | null;
  /** Where the versions disagree, in sentences. */
  notes: string[];
}

/** `path` under a server's address, keeping the path an instance is served under, such as `/pier/`. */
export function underServer(serverUrl: string, path: string): URL {
  const base = new URL(serverUrl);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  return new URL(path.replace(/^\/+/, ""), base);
}
