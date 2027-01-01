/**
 * `pier --version`: this command's version, the daemon's and the server's, and where they disagree.
 *
 * Inside a Run, the daemon that runs it says what it is, through the Run's proxy. Outside one, this machine's
 * runner as the server last heard of it, by the runner token in `$PIER_HOME/runner.json`; the server asked is the
 * one `PIER_URL` names, or else the one that runner belongs to. Whatever cannot be asked is reported as unknown;
 * the command's own version is always printed.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { LOCAL_VERSION_PATH, underServer, type BuildVersion, type DiscoveryResponse, type RunnerSelfResponse, type VersionReport } from "@pier/shared/protocol";

import { runToken } from "./runAuthorization.ts";

/** Set by the npm package's build, to the stamped version; absent when a checkout's build runs. */
declare const PIER_PACKAGE_BUILD: { readonly version: string; readonly sha: string } | undefined;

const TIMEOUT_MS = 5_000;
const SHA = /^[0-9a-f]{40}$/;

export function cliBuild(): VersionReport["cli"] {
  if (typeof PIER_PACKAGE_BUILD !== "undefined") return { version: PIER_PACKAGE_BUILD.version, sha: PIER_PACKAGE_BUILD.sha, from_checkout: false };
  let version = "0.0.0";
  try {
    version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    // The checkout's own version is all there is to say; it is 0.0.0.
  }
  return { version, from_checkout: true };
}

export interface VersionOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly cli?: VersionReport["cli"];
  readonly fetch?: typeof fetch;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const sha = (value: unknown): string | undefined => (typeof value === "string" && SHA.test(value) ? value : undefined);

/** This machine's runner, as the daemon's login saved it; undefined when there is none. */
function savedRunner(env: NodeJS.ProcessEnv): { serverUrl: string; runnerToken: string } | undefined {
  let saved: { server_url?: unknown; runner_token?: unknown };
  try {
    saved = JSON.parse(readFileSync(join(env.PIER_HOME ?? join(homedir(), ".pier"), "runner.json"), "utf8")) as typeof saved;
  } catch {
    return undefined;
  }
  const serverUrl = text(saved.server_url);
  const runnerToken = text(saved.runner_token);
  return serverUrl === undefined || runnerToken === undefined ? undefined : { serverUrl, runnerToken };
}

export async function versionReport({ env, cli = cliBuild(), fetch: fetchFn = fetch }: VersionOptions): Promise<VersionReport> {
  const inRun = env.PIER_PROXY_URL !== undefined;
  const runner = inRun ? undefined : savedRunner(env);
  const base = (inRun ? env.PIER_PROXY_URL : (env.PIER_URL ?? runner?.serverUrl)) ?? "http://127.0.0.1:3000";
  const token = inRun ? runToken(env) : text(env.PIER_TOKEN);

  /** The JSON answer, or undefined for none: unreachable, refused, or not JSON. */
  const ask = async (url: URL, init: { method?: string; token?: string | undefined } = {}): Promise<unknown> => {
    try {
      const response = await fetchFn(url, {
        method: init.method ?? "GET",
        headers: init.token === undefined ? {} : { authorization: `Bearer ${init.token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return response.ok ? await response.json() : undefined;
    } catch {
      return undefined;
    }
  };

  const askServer = async (): Promise<DiscoveryResponse | null> => {
    const said = (await ask(underServer(base, "/api/version"), { token })) as Partial<DiscoveryResponse> | undefined;
    if (said?.product !== "pier") return null;
    return {
      product: "pier",
      api_majors: Array.isArray(said.api_majors) ? said.api_majors : [],
      capabilities: Array.isArray(said.capabilities) ? said.capabilities : [],
      ...(text(said.version) === undefined ? {} : { version: said.version }),
      ...(sha(said.commit) === undefined ? {} : { commit: said.commit }),
      ...(text(said.built_at) === undefined ? {} : { built_at: said.built_at }),
    };
  };

  const askDaemon = async (): Promise<VersionReport["daemon"]> => {
    if (inRun) {
      const said = (await ask(underServer(base, LOCAL_VERSION_PATH), { method: "POST", token })) as Partial<BuildVersion> | undefined;
      const version = text(said?.version);
      return version === undefined ? null : { version, sha: sha(said?.sha), source: "run" };
    }
    if (runner === undefined) return null;
    const said = (await ask(underServer(runner.serverUrl, "/api/runner"), { token: runner.runnerToken })) as Partial<RunnerSelfResponse> | undefined;
    const self = said?.runner;
    const version = text(self?.version);
    if (self === undefined || version === undefined) return null;
    return { version, sha: sha(self.build_sha), source: "server", online: self.online === true, connected_at: self.connected_at ?? null };
  };

  const [server, daemon] = await Promise.all([askServer(), askDaemon()]);

  /** The daemon was built from one of the server's earlier deployments, which has changes for agents since. */
  const behind = async (): Promise<boolean> => {
    if (daemon?.sha === undefined || server?.commit === undefined || daemon.sha === server.commit || token === undefined) return false;
    const url = underServer(base, "/api/changelog");
    url.searchParams.set("since", daemon.sha);
    url.searchParams.set("audience", "agent");
    const said = (await ask(url, { token })) as { commit?: unknown; continuous?: unknown; entries?: unknown } | undefined;
    return said?.commit === server.commit && said.continuous === true && Array.isArray(said.entries) && said.entries.length > 0;
  };

  const notes: string[] = [];
  // A commit that is not known disagrees with nothing.
  if (cli.sha !== undefined && daemon?.sha !== undefined && cli.sha !== daemon.sha) {
    notes.push("This command and the daemon were built from different commits.");
  }
  if (daemon?.sha !== undefined && server?.commit !== undefined && daemon.sha !== server.commit) {
    notes.push(
      (await behind())
        ? "The daemon was built from an earlier deployment of the server: commands among the server's changes since then may not work here yet."
        : "The daemon and the server were built from different commits.",
    );
  }
  return { cli, daemon, server, notes };
}

const short = (commit: string): string => commit.slice(0, 7);

function named({ version, sha: commit }: BuildVersion): string {
  // A package's version carries its commit as build metadata already.
  return commit === undefined || version.includes(commit.slice(0, 12)) ? version : `${version} (${short(commit)})`;
}

export function formatVersionReport({ cli, daemon, server, notes }: VersionReport): string {
  const lines = [`CLI     ${named(cli)}${cli.from_checkout ? ", from a checkout" : ""}`];
  if (daemon === null) {
    lines.push("daemon  unknown");
  } else if (daemon.source === "run") {
    lines.push(`daemon  ${named(daemon)}`);
  } else {
    const when = daemon.connected_at === null || daemon.connected_at === undefined ? "" : ` at ${daemon.connected_at}`;
    lines.push(`daemon  ${named(daemon)}${daemon.online === true ? "" : `, as it reported when it last connected${when}`}`);
  }
  if (server === null) {
    lines.push("server  unknown");
  } else {
    const version = server.version ?? "version not given";
    const commit = server.commit === undefined || version === `0.0.0-${server.commit}` ? "" : ` (${short(server.commit)})`;
    lines.push(`server  ${version}${commit}${server.built_at === undefined ? "" : `, built ${server.built_at}`}`);
  }
  return [...lines, ...notes.map((note) => `Note: ${note}`)].join("\n");
}
