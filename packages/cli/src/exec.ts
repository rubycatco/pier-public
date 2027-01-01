/** `pier exec`: calls executors, by the full names of their models or the names the channel's guide gives, to look at something once, calls them off, and lists what can be called (T-2544). */

import { randomUUID } from "node:crypto";

import {
  EXEC_LIMITS,
  executorCalled,
  formatMinute as minute,
  parseRef,
  UUID_PATTERN,
  type ExecGuideDto,
  type ExecNamesResponse,
  type ExecRequestBody,
  type ExecResponse,
  type ExecStopResponse,
} from "@pier/shared/protocol";

import { postAgainIfLost, UsageError, type Client } from "./api.ts";
import { conversationTarget, parseArgs, pullRequestNumber } from "./arguments.ts";
import { table } from "./format.ts";
import { textGiven } from "./standardInput.ts";

interface ExecContext {
  readonly client: Client;
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
}

const EXIT = { done: 0 } as const;

const USAGE = 'Name the models, then say in quotes what they are to look at: pier exec <name> [<name>...] "Is the reconnect right?" [--with T-9:5 D-12]. pier exec alone lists the names.';

const named = (text: string): boolean => parseRef(text) !== undefined || UUID_PATTERN.test(text.replace(/(?::\d+){1,2}$/, ""));

/** `--with T-9:5 D-12` names both, as one writes it: each reference after the first gets a `--with` of its own. */
function withEachRef(args: readonly string[]): string[] {
  const each: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const argument = args[at] ?? "";
    each.push(argument);
    if (argument !== "--with" && !argument.startsWith("--with=")) continue;
    if (argument === "--with" && at + 1 < args.length) each.push(args[(at += 1)] ?? "");
    while (named(args[at + 1] ?? "")) each.push("--with", args[(at += 1)] ?? "");
  }
  return each;
}

export async function execCommand({ client, show }: ExecContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: withEachRef(args),
    allowPositionals: true,
    options: {
      with: { type: "string", multiple: true },
      follow: { type: "string" },
      repo: { type: "string" },
      commit: { type: "string" },
      pr: { type: "string" },
      stop: { type: "string" },
    },
  });
  const { stop, ...others } = values;
  const options = Object.values(others).some((value) => value !== undefined);

  if (stop !== undefined) {
    if (positionals.length > 0 || options) throw new UsageError("--stop stands alone, with the line of the call: pier exec --stop T-42:17.");
    show(await client.post<ExecStopResponse>("/api/execs/stop", { line: conversationTarget(stop) }), formatExecStopped);
    return EXIT.done;
  }
  if (positionals.length === 0 && !options) {
    show(await client.get<ExecNamesResponse>("/api/execs"), formatExecNames);
    return EXIT.done;
  }

  const names = positionals.slice(0, -1);
  if (names.length === 0) throw new UsageError(USAGE);
  if (names.length > EXEC_LIMITS.names) throw new UsageError(`At most ${EXEC_LIMITS.names} models are called at once, and "${names.join(" ")}" would be ${names.length}. ${USAGE}`);
  if (values.commit !== undefined && values.pr !== undefined) throw new UsageError("Use --commit <sha> or --pr <number>, not both.");
  const pr = values.pr === undefined ? undefined : pullRequestNumber(values.pr);
  const ask = (await textGiven(positionals.at(-1), "what they are to look at"))?.trim() ?? "";
  if (ask === "") throw new UsageError(USAGE);
  const body: ExecRequestBody = {
    names,
    ask,
    ...(values.with === undefined ? {} : { with: values.with.map(conversationTarget) }),
    ...(values.follow === undefined ? {} : { follow: conversationTarget(values.follow) }),
    ...(values.repo === undefined ? {} : { repo: values.repo }),
    ...(values.commit === undefined ? {} : { commit: values.commit }),
    ...(pr === undefined ? {} : { pr }),
    idempotency_key: randomUUID(),
  };
  show(await postAgainIfLost<ExecResponse>(client, "/api/execs", body), formatExecCalled);
  return EXIT.done;
}

const joined = (names: readonly string[]): string => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** What was called, on what, and above all what they do not see: the agent can still call it off and call again. */
export function formatExecCalled({ exec, replayed }: ExecResponse): string {
  const { code } = exec;
  const uncommitted = code?.uncommitted ?? 0;
  const called = (names: readonly string[]): string => joined(names.map((name) => executorCalled(name, exec.named)));
  return [
    `${replayed === true ? "Called before: " : "Called "}${called(exec.names)} on ${exec.computer}, in ${exec.line}.`,
    code === undefined
      ? "  code       none"
      : `  code       ${code.repo} at ${code.commit.slice(0, 12)}${code.pr_number === undefined ? "" : ` (#${code.pr_number})`}${code.prior_commit === undefined ? "" : `, and ${code.prior_commit.slice(0, 12)} from before`}`,
    ...(uncommitted === 0
      ? []
      : [`  NOT SEEN   ${uncommitted} changed ${uncommitted === 1 ? "file is" : "files are"} not committed. If they matter: pier exec --stop ${exec.line}, commit, and call again.`]),
    ...exec.not_given.map(({ ref, reason, names }) => `  not given  ${names === undefined ? "" : `to ${called(names)}: `}${ref}, as ${reason}`),
    `  until      ${minute(exec.deadline_at)} at the latest`,
    `${exec.names.length === 1 ? "The report comes" : "Their reports come together"} here and ${exec.names.length === 1 ? "wakes" : "wake"} you: end your turn when you have nothing else to do. pier exec --stop ${exec.line} calls it off, and then nothing wakes you.`,
  ].join("\n");
}

export function formatExecNames({ names, guide }: ExecNamesResponse): string {
  const full =
    names.length === 0
      ? "No model can be called now. A computer offers its own once it runs macOS, its daemon is up to date and connected, and it can hold them in a sandbox there."
      : table(names.map(({ name, computers }) => [name, `on ${computers.join(", ")}`]));
  return [...(guide === undefined ? [] : [formatGuideExecutors(guide), "By the full names of their models:"]), full, ...(names.length === 0 ? [] : [USAGE])].join("\n\n");
}

/** Those that the channel's guide names, each with what it stands for, and the lines there that name nobody. */
function formatGuideExecutors({ doc, executors, problems }: ExecGuideDto): string {
  const rows = executors.map(({ name, model, with: docs, computers }) => [
    name,
    [model, ...(docs.length === 0 ? [] : ["--with", ...docs])].join(" "),
    computers.length === 0 ? `cannot be called now: no computer offers ${model}` : `on ${computers.join(", ")}`,
  ]);
  return [`Named in ${doc}, the channel's guide:`, ...(rows.length === 0 ? [] : [table(rows)]), ...problems.map((problem) => `NOT READ  ${problem}`)].join("\n");
}

export function formatExecStopped({ line, stopped }: ExecStopResponse): string {
  return stopped === 0 ? `The call in ${line} had ended before. Nothing was stopped.` : `Called off ${line}: ${stopped} ${stopped === 1 ? "executor was" : "executors were"} still at work. Nothing of it wakes you any more.`;
}
