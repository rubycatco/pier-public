/**
 * Manage › GitHub (server: http/githubRoutes.ts, T-887): what the page says about the GitHub App that tells this
 * server when a Task's pull request changes, and the links it builds to register and install one.
 */

import type { GithubSetupResponse } from "@pier/shared/protocol";

import { describeLastReply } from "../messages/threadSignals.ts";

/** How to give the server an address GitHub can reach, in the public copy of the guide. */
export const REACHABLE_GUIDE_URL = "https://github.com/rubycatco/pier-public/blob/main/docs/self-hosting.md#a-server-on-another-machine";

/** Whose settings the App is registered under: the person's own account, or an organization's. */
export type GithubAccount = { readonly kind: "personal" } | { readonly kind: "organization"; readonly name: string };

/** What GitHub may name an organization: letters, digits and single hyphens, at most 39. */
const ORGANIZATION_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export const validOrganization = (name: string): boolean => ORGANIZATION_NAME.test(name.trim());

/** What the App asks for: read-only, and the four events that may change how a pull request stands. */
export const APP_PERMISSIONS = ["Pull requests", "Issues", "Checks"] as const;
export const APP_EVENTS = ["Pull request", "Pull request review", "Issue comment", "Check suite"] as const;

const settingsBase = (account: GithubAccount): string =>
  account.kind === "personal" ? "https://github.com/settings" : `https://github.com/organizations/${encodeURIComponent(account.name.trim())}/settings`;

/**
 * GitHub's page for a new App, filled in with this server's address (docs.github.com, "Registering a GitHub App using
 * URL parameters"). Only the secret cannot be filled in. `anyAccount` makes the App public, which is what lets one
 * App be installed on repositories of several accounts. After an installation GitHub sends the owner back here.
 */
export function registrationUrl({ origin, webhookPath, account, anyAccount }: {
  readonly origin: string;
  readonly webhookPath: string;
  readonly account: GithubAccount;
  readonly anyAccount: boolean;
}): string {
  const params = new URLSearchParams({
    url: origin,
    webhook_active: "true",
    webhook_url: origin + webhookPath,
    public: String(anyAccount),
    pull_requests: "read",
    checks: "read",
    issues: "read",
    setup_url: `${origin}/#/manage?section=github`,
  });
  for (const event of ["pull_request", "pull_request_review", "issue_comment", "check_suite"]) params.append("events[]", event);
  return `${settingsBase(account)}/apps/new?${params.toString()}`;
}

/** Where the account's Apps are listed, to open one and choose Install App. */
export const appsUrl = (account: GithubAccount): string => `${settingsBase(account)}/apps`;

/**
 * Why GitHub cannot reach the server at this address, or undefined when it may: a loopback or private address, or
 * a name only the local network knows. What the page cannot tell, such as a firewall, the status line shows later.
 */
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan"];
/** Loopback, private and link-local addresses; 172.16/12, 100.64/10 and fc00::/7 are matched apart. */
const LOCAL_PREFIXES = ["127.", "10.", "192.168.", "169.254.", "fe80:"];

export function unreachableReason(location: { readonly hostname: string }): string | undefined {
  const host = location.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const local =
    host === "localhost" || host === "::1" || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix)) || LOCAL_PREFIXES.some((prefix) => host.startsWith(prefix)) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) || /^f[cd][0-9a-f]{2}:/.test(host) ||
    (!host.includes(".") && !host.includes(":"));
  return local ? `GitHub cannot reach ${location.hostname}: it is an address of this computer or its network.` : undefined;
}

export type GithubTone = "neutral" | "amber" | "emerald";

export interface GithubStatusLine {
  readonly tone: GithubTone;
  /** A word or two for the section's head. */
  readonly label: string;
  readonly text: string;
}

const ago = (at: string, nowMs: number, timeZone?: string): string => describeLastReply(at, nowMs, timeZone) ?? at;

/**
 * What the status says. A delivery that passed the check says the App reaches this server with the right secret,
 * not that it is installed anywhere: GitHub's `ping` comes before any installation. One that failed is said apart,
 * and is not put down to GitHub: anyone can send a request to the address.
 */
export function githubStatus(setup: GithubSetupResponse, nowMs: number, timeZone?: string): { readonly main: GithubStatusLine; readonly rejected?: string } {
  const rejected = setup.last_rejected_at === null
    ? undefined
    : `Some requests failed the signature check, the last ${ago(setup.last_rejected_at, nowMs, timeZone)}. If they came from your App, its Webhook secret differs from the one here: compare with its Recent Deliveries.`;
  const main: GithubStatusLine =
    setup.secret === "none"
      ? { tone: "neutral", label: "Not set up", text: "Agents hear about their pull requests in rounds 2 minutes apart." }
      : setup.last_verified_at !== null
        ? { tone: "emerald", label: "Working", text: `Last verified delivery ${ago(setup.last_verified_at, nowMs, timeZone)}.` }
        : { tone: "amber", label: "Waiting", text: `No verified delivery since the server started ${ago(setup.since, nowMs, timeZone)}. GitHub sends one when the App is made or installed, and on each pull request event.` };
  return rejected === undefined ? { main } : { main, rejected };
}
