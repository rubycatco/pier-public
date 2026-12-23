import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import type { GithubSecretResponse, GithubSetupResponse } from "@pier/shared/protocol";

import {
  APP_EVENTS, APP_PERMISSIONS, appsUrl, githubStatus, REACHABLE_GUIDE_URL, registrationUrl, unreachableReason, validOrganization, type GithubAccount,
} from "../manage/githubSetup.ts";
import { hashForManageSection } from "../routes.ts";
import { formatFullDateTime } from "../time.ts";
import { ALERT, CHIP, DANGER_BUTTON, FIELD, FIELD_HELP, Icon, LINK, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, TONE } from "./bits.tsx";
import { reportFailure, toasts } from "./kit.tsx";
import { NOTE, SectionHead } from "./ManageShared.tsx";
import { messageOf, useDisplayTimeZone, useSession } from "./session.ts";

const SETUP_KEY = ["github-setup"] as const;
const PANEL = "mt-3 rounded-xl bg-ink-50 p-4 ring-1 ring-ink-200 dark:bg-ink-900 dark:ring-ink-800";
const STEP = "space-y-2 border-t border-ink-200 pt-3 first:border-t-0 first:pt-0 dark:border-ink-800";
const CODE = "rounded bg-ink-100 px-1 py-px font-mono text-[12px] break-all dark:bg-ink-800";

function copy(text: string, what: string): void {
  if (navigator.clipboard?.writeText === undefined) {
    reportFailure(`Could not copy the ${what}`, "Clipboard access is not available in this browser.");
    return;
  }
  void navigator.clipboard.writeText(text).then(
    () => toasts.add({ title: `Copied the ${what}`, timeout: 2500 }),
    (failure: unknown) => reportFailure(`Could not copy the ${what}`, messageOf(failure)),
  );
}

/** A value to paste into GitHub, with a button that copies it. */
function Copyable({ value, what, testId }: { readonly value: string; readonly what: string; readonly testId: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <code className={`${CODE} min-w-0 flex-1 py-1`} data-testid={testId}>{value}</code>
      <button type="button" className={OUTLINE_BUTTON} onClick={() => copy(value, what)}>
        <Icon name="copy" className="size-3.5" />
        Copy
      </button>
    </div>
  );
}

/**
 * Manage › GitHub (T-887): connecting the GitHub App that tells this server when a Task's pull request changes.
 * The secret is made here and kept by the server, unless its environment sets one, which wins; it is shown once.
 */
export function GithubSection({ nowMs, expanded }: { readonly nowMs: number; readonly expanded: boolean }) {
  const { effective: timeZone } = useDisplayTimeZone();
  const { api } = useSession();
  const setup = useQuery({ queryKey: SETUP_KEY, queryFn: api.githubSetup, refetchOnWindowFocus: "always" });
  const data = setup.data;
  const status = data === undefined ? undefined : githubStatus(data, nowMs, timeZone);
  return (
    <section id="manage-github" aria-labelledby="manage-github-heading" className="border-t border-ink-200 pt-4 pb-6 dark:border-ink-800">
      <SectionHead
        id="manage-github-heading"
        title="GitHub"
        summary={status !== undefined && <span className={`${CHIP} ${TONE[status.main.tone]}`} data-testid="github-state">{status.main.label}</span>}
        action={expanded ? (
          <button type="button" className={QUIET_BUTTON} disabled={setup.isFetching} onClick={() => void setup.refetch()}>
            <Icon name="retry" className="size-3.5" />
            Check again
          </button>
        ) : (
          <a href={hashForManageSection("github")} className={OUTLINE_BUTTON}>
            GitHub settings <Icon name="next" className="size-3.5" />
          </a>
        )}
      />
      {expanded && (
        <GithubSettings data={data} status={status} timeZone={timeZone} error={setup.error} />
      )}
    </section>
  );
}

/** Only the open settings hold the one-time secret and the confirmation to replace or remove it. */
function GithubSettings({ data, status, timeZone, error }: {
  readonly data: GithubSetupResponse | undefined;
  readonly status: ReturnType<typeof githubStatus> | undefined;
  readonly timeZone: string;
  readonly error: unknown;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const [made, setMade] = useState<GithubSecretResponse>();
  const [confirming, setConfirming] = useState<"renew" | "remove">();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [accountKind, setAccountKind] = useState<GithubAccount["kind"]>("personal");
  const [organization, setOrganization] = useState("");
  const [anyAccount, setAnyAccount] = useState(false);
  const [anyway, setAnyway] = useState(false);

  const unreachable = unreachableReason(window.location);
  const account: GithubAccount | undefined =
    accountKind === "personal" ? { kind: "personal" } : validOrganization(organization) ? { kind: "organization", name: organization.trim() } : undefined;

  const change = async (work: () => Promise<GithubSecretResponse | GithubSetupResponse>): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    try {
      const answer = await work();
      setMade("created_at" in answer ? answer : undefined);
      setConfirming(undefined);
      await queries.invalidateQueries({ queryKey: SETUP_KEY });
    } catch (failure) {
      setProblem(messageOf(failure));
    }
    setBusy(false);
  };

  return (
    <>
      <p className={`mt-1 ${NOTE}`}>
        A GitHub App can tell Pier when a Task's pull request changes, so agents hear of checks, Codex reviews and merges within seconds rather than
        at the next 2-minute round. Pier reads nothing from what it sends, and it needs no private key and no permission to write.
      </p>

      {data === undefined ? (
        <p className={`mt-2 ${NOTE}`}>{error ? `Could not load: ${messageOf(error)}` : "Loading…"}</p>
      ) : (
        <div className={`${PANEL} space-y-3 text-sm`}>
          <div className="space-y-1" data-testid="github-status">
            <p>{status!.main.text}</p>
            {status!.rejected !== undefined && <p className="text-amber-800 dark:text-amber-300" data-testid="github-rejected">{status!.rejected}</p>}
          </div>

          {unreachable !== undefined && data.secret === "none" && !anyway ? (
            <div className="space-y-2" data-testid="github-unreachable">
              <p className={FIELD_HELP}>
                {unreachable} If the server has an address GitHub reaches, open Pier there to set this up: the links here use the address this page is
                open at. Without one, agents still hear about their pull requests every 2 minutes.
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <a className={LINK} href={REACHABLE_GUIDE_URL} target="_blank" rel="noreferrer">Give the server an address</a>
                <button type="button" className={QUIET_BUTTON} onClick={() => setAnyway(true)}>Show the steps anyway</button>
              </div>
            </div>
          ) : (
            <ol className="space-y-3">
              <li className={STEP}>
                <h3 className="font-semibold">1. The secret</h3>
                {data.secret === "env" ? (
                  <p className={FIELD_HELP}>
                    The server's environment sets <code className={CODE}>PIER_GITHUB_WEBHOOK_SECRET</code>: the App's Webhook secret must be that value.
                    {data.stored_at !== null && <> A secret made here on {formatFullDateTime(data.stored_at, timeZone)} is not used meanwhile, and would be again once the variable is removed.</>}
                  </p>
                ) : data.secret === "pier" ? (
                  <p className={FIELD_HELP}>Made here on {formatFullDateTime(data.stored_at ?? data.since, timeZone)}.{made === undefined && " Pier keeps it; it was shown once."}</p>
                ) : (
                  <p className={FIELD_HELP}>GitHub signs each delivery with a secret you both know. Pier makes it and keeps it; you paste it into the App once.</p>
                )}
                {made !== undefined && (
                  <div className="space-y-1.5" data-testid="github-new-secret">
                    <Copyable value={made.secret} what="secret" testId="github-secret-value" />
                    <p className={FIELD_HELP}>Shown this once: paste it into the App's <strong>Webhook secret</strong>. If you lose it, make a new one.</p>
                  </div>
                )}
                {confirming === undefined ? (
                  <div className="flex flex-wrap gap-2">
                    {data.secret === "none" && (
                      <button type="button" className={PRIMARY_BUTTON} disabled={busy} onClick={() => void change(api.makeGithubSecret)}>Make a secret</button>
                    )}
                    {data.secret === "pier" && (
                      <button type="button" className={OUTLINE_BUTTON} disabled={busy} onClick={() => setConfirming("renew")}>Make a new secret</button>
                    )}
                    {data.stored_at !== null && (
                      <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={() => setConfirming("remove")}>
                        {data.secret === "env" ? "Delete the stored secret" : "Disconnect"}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2 rounded-lg bg-white p-3 ring-1 ring-ink-200 dark:bg-ink-950 dark:ring-ink-800" data-testid="github-confirm">
                    <p className={FIELD_HELP}>
                      {confirming === "renew"
                        ? "The App's deliveries are refused from now until you paste the new secret into it."
                        : data.secret === "env"
                          ? "The environment's secret stays in use; nothing comes back once the variable is removed."
                          : "Pier refuses GitHub's deliveries from now on, and agents hear about pull requests every 2 minutes. The App stays on GitHub until you delete it there."}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className={confirming === "renew" ? PRIMARY_BUTTON : DANGER_BUTTON}
                        disabled={busy}
                        onClick={() => void change(confirming === "renew" ? api.makeGithubSecret : api.removeGithubSecret)}
                      >
                        {confirming === "renew" ? "Make a new secret" : "Remove the secret"}
                      </button>
                      <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={() => setConfirming(undefined)}>Cancel</button>
                    </div>
                  </div>
                )}
                {problem !== undefined && <p className={ALERT} role="alert">{problem}</p>}
              </li>

              <li className={STEP}>
                <h3 className="font-semibold">2. Register the App</h3>
                {unreachable !== undefined && <p className={FIELD_HELP}>{unreachable}</p>}
                <fieldset className="space-y-1.5">
                  <legend className={FIELD_HELP}>Your repositories belong to</legend>
                  <label className="flex items-center gap-2">
                    <input type="radio" name="github-account" checked={accountKind === "personal"} onChange={() => setAccountKind("personal")} />
                    your own GitHub account
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-2">
                      <input type="radio" name="github-account" checked={accountKind === "organization"} onChange={() => setAccountKind("organization")} />
                      the organization
                    </label>
                    <input
                      className={`${FIELD} w-44 py-1`}
                      aria-label="Organization name"
                      placeholder="name"
                      value={organization}
                      onFocus={() => setAccountKind("organization")}
                      onChange={(event) => setOrganization(event.target.value)}
                    />
                  </div>
                  <label className="flex items-start gap-2">
                    <input type="checkbox" className="mt-1" checked={anyAccount} onChange={(event) => setAnyAccount(event.target.checked)} />
                    <span>
                      and to other accounts as well
                      <span className={`block ${NOTE}`}>
                        A private App installs only on the account that owns it. One that may be installed on any account can be installed by anyone who
                        finds it; it reads nothing of theirs, and their deliveries can at most use up the rounds brought forward.
                      </span>
                    </span>
                  </label>
                </fieldset>
                {account === undefined ? (
                  <p className={NOTE}>Type the organization's name as it is in its GitHub address.</p>
                ) : (
                  <a
                    className={`${PRIMARY_BUTTON} w-fit`}
                    href={registrationUrl({ origin: window.location.origin, webhookPath: data.webhook_path, account, anyAccount })}
                    target="_blank"
                    rel="noreferrer"
                    data-testid="github-register"
                  >
                    Register the App on GitHub
                  </a>
                )}
                <p className={FIELD_HELP}>
                  GitHub's page opens filled in. Give the App a name, paste the secret into <strong>Webhook secret</strong> (a link cannot fill that in),
                  and choose <strong>Create GitHub App</strong>. Skip the private key.
                </p>
                <details className="text-[13px]">
                  <summary className="cursor-pointer text-ink-700 dark:text-ink-300">Use an App you already have</summary>
                  <div className={`mt-2 space-y-2 ${FIELD_HELP}`}>
                    <p>In the App's settings, set <strong>Webhook URL</strong> to this, keep it <strong>Active</strong>, and set <strong>Webhook secret</strong> to the secret above:</p>
                    <Copyable value={window.location.origin + data.webhook_path} what="webhook URL" testId="github-webhook-url" />
                    <p>
                      Under <strong>Permissions &amp; events</strong>, give read-only access to {APP_PERMISSIONS.join(", ")}, and subscribe to {APP_EVENTS.join(", ")}.
                      Then install it on the repositories as below. An App has one webhook URL: whatever it pointed to before stops getting deliveries.
                    </p>
                  </div>
                </details>
              </li>

              <li className={STEP}>
                <h3 className="font-semibold">3. Install it</h3>
                <p className={FIELD_HELP}>
                  Open the App from{" "}
                  <a className={LINK} href={appsUrl(account ?? { kind: "personal" })} target="_blank" rel="noreferrer">the account's GitHub Apps</a>,
                  choose <strong>Install App</strong>, and select the repositories your agents open pull requests in, on each account they belong to.
                  GitHub then brings you back here.
                </p>
              </li>

              <li className={STEP}>
                <h3 className="font-semibold">4. Check</h3>
                <p className={FIELD_HELP}>
                  GitHub sends a delivery when the App is made and when it is installed. Once one passes the check, the status above says so; it does not
                  tell which repositories the App is installed on, which GitHub shows under the App's <strong>Install App</strong>.
                </p>
              </li>
            </ol>
          )}
        </div>
      )}
    </>
  );
}
