import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  HANDLE_PATTERN,
  type CredentialLimitDto,
  type ManagedAgentDto,
  type QueuedWakeDto,
  type RunDto,
} from "@pier/shared/protocol";
import { buildComputersSectionSummary, normalizePairCode, suggestedName } from "../manage/manageView.ts";
import {
  cliFileName,
  cliInstallCommand,
  DOWNLOADS_FOLDER,
  installScriptCommand,
} from "../manage/cliInstall.ts";
import { COMPUTERS_HASH, navigateHash } from "../routes.ts";
import { ALERT, BackLink, CHIP, FIELD, HEADER, PAGE_TITLE, OUTLINE_BUTTON, PRESSED_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, TONE } from "./bits.tsx";
import { saveBlobAs } from "./ImagePreview.tsx";
import { reportFailure } from "./kit.tsx";
import { messageOf, useRunners, useSession } from "./session.ts";
import { FORM_CARD, LABEL, NAME_RULE, NOTE, useRefresh } from "./ManageShared.tsx";
import { ComputerCards } from "./ComputerCard.tsx";
import { usePane } from "./PaneContext.ts";
import { sidePaneMainClass } from "./SidePane.tsx";
import { useKeepScroll } from "./useKeepScroll.ts";

export function Computers({
  notice,
  pairCode,
  runnersQuery,
  agents,
  runs,
  queued,
  limits,
  nowMs,
  onFilterAgentsByComputer,
}: {
  readonly notice: ReactNode;
  readonly pairCode: string | undefined;
  readonly runnersQuery: ReturnType<typeof useRunners>;
  readonly agents: readonly ManagedAgentDto[] | undefined;
  readonly runs: readonly RunDto[] | undefined;
  readonly queued: readonly QueuedWakeDto[];
  readonly limits: readonly CredentialLimitDto[];
  readonly nowMs: number;
  onFilterAgentsByComputer(runnerId: string): void;
}) {
  const { open } = usePane();
  const keepScroll = useKeepScroll(open);
  const [adding, setAdding] = useState(pairCode !== undefined);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const runnersList = runnersQuery.data?.runners;

  const sectionSummary = useMemo(
    () => buildComputersSectionSummary({ runners: runnersList, runs, queued }),
    [runnersList, runs, queued],
  );

  const closeAdd = useCallback(() => {
    setAdding(false);
    queueMicrotask(() => addButtonRef.current?.focus({ preventScroll: true }));
  }, []);

  return (
    <div ref={keepScroll} className={`@container min-h-0 min-w-0 flex-col ${sidePaneMainClass(open)}`}>
      <header className={HEADER}>
        <BackLink />
        <h1 className={PAGE_TITLE} id="computers-heading">Computers</h1>
        {runnersList && <span className={`${CHIP} font-mono tabular-nums ${TONE.neutral}`}>{runnersList.length}</span>}
        {
          // Each card says how many are at work there; the heading adds only what the cards do not sum up.
          (sectionSummary.alertNotes.length > 0 || sectionSummary.waitingNote !== null) && (
            <span
              className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs tabular-nums"
            >
              {sectionSummary.alertNotes.map((note) => (
                <span key={note} className={`${CHIP} ${TONE.amber}`}>
                  {note}
                </span>
              ))}
              {sectionSummary.waitingNote !== null && (
                <span className="text-ink-500 @max-md:hidden dark:text-ink-400">{sectionSummary.waitingNote}</span>
              )}
            </span>
          )
        }
        <div className="ml-auto">
          <button
            ref={addButtonRef}
            type="button"
            aria-expanded={adding}
            aria-label="Add a computer"
            className={adding ? PRESSED_BUTTON : OUTLINE_BUTTON}
            onClick={() => setAdding((wasAdding) => !wasAdding)}
          >
            <span>Add<span className="@max-[350px]:hidden"> a computer</span></span>
          </button>
        </div>
      </header>
      {notice}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <section className="computers mx-auto w-full max-w-[71rem] px-3 pb-4 @md:px-5 @md:pt-1.5" id="manage-computers" aria-labelledby="computers-heading">
          {adding && <AddComputer initialCode={pairCode ?? ""} onDone={closeAdd} />}

          {runnersList === undefined ? (
            <p className="mt-2.5 text-sm text-ink-500">
              {runnersQuery.error === null ? "Loading…" : messageOf(runnersQuery.error)}
            </p>
          ) : runnersList.length === 0 ? (
            <div className="mt-2.5 rounded-lg border border-dashed border-ink-200 px-4 py-6 text-center dark:border-ink-800">
              <p className="text-sm text-ink-500 dark:text-ink-400">
                No computers are paired yet. Each runs the Pier daemon as you, with your logins. Add a computer shows how
                to install it on one and pair it.
              </p>
            </div>
          ) : (
            <ComputerCards
              runners={runnersList}
              usage={runnersQuery.data?.usage ?? []}
              agents={agents}
              runs={runs}
              queued={queued}
              limits={limits}
              nowMs={nowMs}
              onFilterAgentsByComputer={onFilterAgentsByComputer}
            />
          )}
        </section>
      </div>
    </div>
  );
}

function AddComputer({ initialCode, onDone }: { readonly initialCode: string; onDone(): void }) {
  const { api } = useSession();
  const refresh = useRefresh();
  const [code, setCode] = useState(initialCode);
  const [name, setName] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const normalized = normalizePairCode(code);
  const complete = normalized.length === 8;
  const waiting = useQuery({
    queryKey: ["manage", "pairing", normalized],
    queryFn: () => api.pairing(code),
    enabled: complete,
    retry: false,
  });
  const machine = complete ? waiting.data?.machine : undefined;
  const chosenName = name ?? (machine === undefined ? "" : suggestedName(machine));

  const approve = (event: FormEvent): void => {
    event.preventDefault();
    const submittedFrom = location.hash;
    setBusy(true);
    setProblem(undefined);
    api.approvePairing(code, chosenName).then(
      () => {
        refresh();
        if (initialCode && location.hash === submittedFrom) navigateHash(COMPUTERS_HASH, "replace");
        onDone();
      },
      (error: unknown) => {
        setBusy(false);
        setProblem(messageOf(error));
      },
    );
  };

  return (
    <form
      className={FORM_CARD}
      onSubmit={approve}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) {
          event.preventDefault();
          onDone();
        }
      }}
      aria-label="Add a computer"
    >
      {initialCode === "" ? (
        <InstallCli />
      ) : (
        <p className={NOTE}>Approve it only if your own computer shows this code.</p>
      )}

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex max-w-full flex-col gap-1">
          <span className={LABEL}>{initialCode === "" ? "2. Pairing code" : "Pairing code"}</span>
          <input
            className={`${FIELD} w-36 max-w-full font-mono tracking-wider uppercase`}
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
              setName(undefined);
            }}
            placeholder="ABCD-EFGH"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            required
          />
        </label>
        <label className="flex max-w-full flex-col gap-1">
          <span className={LABEL}>Name</span>
          <input
            className={`${FIELD} w-48 max-w-full`}
            value={chosenName}
            onChange={(event) => setName(event.target.value)}
            placeholder="mac-mini"
            pattern={HANDLE_PATTERN.source}
            title={NAME_RULE}
            required
          />
        </label>
        <button type="submit" className={PRIMARY_BUTTON} disabled={busy || machine === undefined}>
          {busy ? "Approving…" : "Approve"}
        </button>
        <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>

      <p role="status" className="border-t border-ink-200 pt-3 text-sm leading-relaxed break-words dark:border-ink-800">
        {!complete ? (
          <span className="text-ink-500">Enter the 8-letter code it shows.</span>
        ) : waiting.isPending ? (
          <span className="text-ink-500">Looking for it…</span>
        ) : machine !== undefined ? (
          <span className="text-emerald-700 dark:text-emerald-400">
            <span className="font-mono">{machine}</span> is waiting to be added.
          </span>
        ) : (
          <span className="text-red-700 dark:text-red-400">{messageOf(waiting.error)}</span>
        )}
      </p>

      {problem !== undefined && (
        <p role="alert" className={ALERT}>
          {problem}
        </p>
      )}
    </form>
  );
}

/**
 * Step 1 of Add a computer: the one command that installs the package this server offers, pairs the computer and runs
 * its daemon as a service. A package from before the install script is installed by hand instead: saved here, its
 * SHA-256 checked first, then one command for the file. Nothing here holds up the approval below.
 */
function InstallCli() {
  const { api } = useSession();
  const offered = useQuery({ queryKey: ["runner-package"], queryFn: () => api.runnerPackage(), retry: false });
  const [downloading, setDownloading] = useState(false);
  const [downloadProblem, setDownloadProblem] = useState<string>();
  const [copied, setCopied] = useState(false);
  const target = offered.data ?? undefined;
  const oneLine = target?.installScript === true;
  const command = target === undefined ? undefined : oneLine ? installScriptCommand(location.origin) : cliInstallCommand(target, location.origin);

  const download = (): void => {
    if (target === undefined) return;
    setDownloading(true);
    setDownloadProblem(undefined);
    api
      .downloadRunnerPackage(target)
      .then(
        (blob) => saveBlobAs(blob, cliFileName(target)),
        (error: unknown) => setDownloadProblem(messageOf(error)),
      )
      .finally(() => setDownloading(false));
  };

  const copyCommand = (): void => {
    if (command === undefined) return;
    if (navigator.clipboard === undefined) {
      reportFailure("Clipboard is unavailable", "Select and copy the command manually.");
      return;
    }
    navigator.clipboard.writeText(command).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2_000);
      },
      () => reportFailure("Could not copy command", "Select and copy the command manually."),
    );
  };

  const checkoutSteps = "“Running a computer from a checkout” in the repository’s docs/computers.md";

  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium">1. Install Pier on the computer</p>
      {offered.isPending ? (
        <p className={NOTE}>Looking for the CLI package…</p>
      ) : offered.isError ? (
        <p role="alert" className={`${ALERT} flex flex-wrap items-center gap-2`}>
          <span>Could not look for the CLI package: {messageOf(offered.error)}</span>
          <button type="button" className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`} onClick={() => void offered.refetch()}>
            Try again
          </button>
        </p>
      ) : target === undefined || command === undefined ? (
        <p className={NOTE}>
          This server has not released a CLI package yet. Until it does, a computer runs the daemon from a copy of the
          Pier repository: see {checkoutSteps}.
        </p>
      ) : oneLine ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm">In a terminal on that computer, macOS or Linux, run</p>
            <button
              type="button"
              onClick={copyCommand}
              aria-label="Copy install command"
              className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`}
            >
              {copied ? "Copied" : "Copy command"}
            </button>
          </div>
          <pre className="rounded-md bg-white px-2.5 py-1.5 font-mono text-xs break-all whitespace-pre-wrap ring-1 ring-ink-200 ring-inset dark:bg-ink-950 dark:ring-ink-800">
            {command}
          </pre>
          <p className={NOTE}>
            It prints an 8-letter code: enter it below, and approve only a code shown on your own computer. Then it
            installs Pier {target.version}, its SHA-256 checked, and runs the daemon as a service (launchd on macOS,
            systemd on Linux): it starts when you log in and is restarted when it exits, so the terminal can be closed.
            It uses Node.js 24 or later when the computer has it, and otherwise fetches Node.js for Pier alone. The
            computer also needs a signed-in agent runtime: Claude Code, Codex, Antigravity, Kimi Code, DeepSeek
            Harness or MiniMax Code. Run the same command again to upgrade: it waits for the agents’ turns to end.
          </p>
          <p className={NOTE}>Running it from a copy of the Pier repository instead? See {checkoutSteps}.</p>
        </>
      ) : (
        <>
          <p className={NOTE}>
            It needs Node.js 24 or later, with a global npm folder you can write to (Homebrew’s{" "}
            <code className="font-mono">brew install node</code> gives one), and a signed-in agent runtime: Claude
            Code, Codex, Antigravity, Kimi Code, DeepSeek Harness or MiniMax Code.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={OUTLINE_BUTTON} disabled={downloading} onClick={download}>
              {downloading ? "Downloading…" : `Download ${cliFileName(target)}`}
            </button>
            <span className={NOTE}>Its SHA-256 is checked before it is saved.</span>
          </div>
          {downloadProblem !== undefined && (
            <p role="alert" className={ALERT}>
              Could not download it: {downloadProblem}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <p className="text-sm">Then, in a terminal on that computer, run</p>
            <button
              type="button"
              onClick={copyCommand}
              aria-label="Copy install command"
              className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`}
            >
              {copied ? "Copied" : "Copy command"}
            </button>
          </div>
          <pre className="rounded-md bg-white px-2.5 py-1.5 font-mono text-xs break-all whitespace-pre-wrap ring-1 ring-ink-200 ring-inset dark:bg-ink-950 dark:ring-ink-800">
            {command}
          </pre>
          <p className={NOTE}>
            Saved it somewhere else? Change <code className="font-mono">{DOWNLOADS_FOLDER}</code> to that folder. The
            login prints a link to this page with an 8-letter code: approve only a code shown on your own computer.
            Then the daemon is installed as a launchd service on macOS: it starts when you log in and is restarted when
            it exits, so the terminal can be closed. On Linux, the last step says to use{" "}
            <code className="font-mono">pier daemon install --no-service</code>, which prints the command to hand to a
            supervisor of your own.
          </p>
          <p className={NOTE}>Running it from a copy of the Pier repository instead? See {checkoutSteps}.</p>
        </>
      )}
    </div>
  );
}
