/**
 * Which Claude accounts an agent uses, in order (T-2323): as its details page tells it, and as its settings form sets
 * it. For an agent of another runtime it is whose account the Claude reviews of its Tasks run on.
 */

import { CLAUDE_ACCOUNT_LIMITS, claudeAccountUnavailable, type ClaudeAccountRef, type RunnerDto } from "@pier/shared/protocol";
import { ALERT_TEXT, Icon, FIELD, FIELD_LABEL, ICON_BUTTON_SM, QUIET_BUTTON } from "@pier/design/bits";
import { Select } from "@pier/design/kitSelect";

import { accountName, accountObstacle, CLAUDE, hasOtherAccounts, movedBy, optionsAt, refKey, sameOrder, standingNote, type AgentAccounts } from "../agents/claudeAccounts.ts";
import { runtimeName } from "../agents/agentDetails.ts";
import { NOTE } from "./ManageShared.tsx";
import { formatTime } from "../time.ts";

export const accountsLabel = (runtime: string | null): string => (runtime === CLAUDE ? "Claude account" : "Claude account for reviews");

/** What is set, and what each account waits for. In amber only where that holds the agent up. */
export function AccountsSet({ set, runtime }: { readonly set: AgentAccounts; readonly runtime: string | null }) {
  const holds = runtime === CLAUDE && set.held !== undefined;
  const rows = set.accounts.map((account, index) => {
    const note = standingNote(account, (iso) => formatTime(iso));
    return (
      <li key={`${index} ${account.name}`}>
        {set.from === "computer" ? (
          <span className="text-ink-500 dark:text-ink-400">Computer default ({accountName(account.name)})</span>
        ) : (
          <span className="font-medium">
            {set.accounts.length > 1 && `${index + 1}. `}
            {accountName(account.name)}
          </span>
        )}
        {note !== undefined && <span className={`block text-xs ${holds ? ALERT_TEXT : "text-ink-500 dark:text-ink-400"}`}>{note}</span>}
      </li>
    );
  });
  return <ul className="space-y-1">{rows}</ul>;
}

/** Whether there is something to choose, or something chosen before to change. */
export const showsAccounts = (runner: RunnerDto | undefined, order: readonly ClaudeAccountRef[]): boolean => order.length > 0 || hasOtherAccounts(runner);

/** Each account in its place, the first used first; or the computer's default, which stands alone. */
export function AccountsField({
  handle,
  runtime,
  runner,
  opened,
  order,
  onChange,
}: {
  readonly handle: string;
  readonly runtime: string;
  readonly runner: RunnerDto | undefined;
  /** As it was when the form opened. */
  readonly opened: readonly ClaudeAccountRef[];
  readonly order: readonly ClaudeAccountRef[];
  onChange(order: readonly ClaudeAccountRef[]): void;
}) {
  if (!showsAccounts(runner, order) && !showsAccounts(runner, opened)) return null;
  const label = accountsLabel(runtime);
  const byDefault = `Computer default (${accountName(runner?.claude_accounts?.default_account?.name)})`;
  const free = order.length === 0 ? [] : optionsAt(order, order.length, runner);
  const unusable = runner === undefined ? [] : order.flatMap((each) => {
    const obstacle = accountObstacle(each, runner);
    return obstacle === undefined ? [] : [`${claudeAccountUnavailable(each.name, obstacle)}.`];
  });
  const several = order.length > 1;
  const notes =
    runtime === CLAUDE
      ? [
          ...(several ? ["Each new turn uses the first of these with usage left, and never another account."] : []),
          ...(sameOrder(opened, order)
            ? []
            : ["A turn at work ends on the account it began with. The next one starts a new session, and its account is sent the conversation so far."]),
        ]
      : [`@${handle} runs on ${runtimeName(runtime)}: this is only for the Claude reviews of its Tasks.`];
  return (
    <>
      <div role="group" aria-label={`${label} of @${handle}`} className="col-span-full flex max-w-md min-w-0 flex-col gap-1">
        <span className={FIELD_LABEL}>{label}</span>
        {(order.length === 0 ? [undefined] : order).map((current, index) => {
          const options = optionsAt(order, index, runner);
          return (
            <div key={current === undefined ? "default" : refKey(current)} className="flex min-w-0 items-center gap-1">
              <Select
                label={index === 0 ? `${label} of @${handle}` : `${label} ${index + 1} of @${handle}`}
                value={current === undefined ? "" : refKey(current)}
                options={[...(index === 0 ? [{ value: "", label: byDefault }] : []), ...options.map((option) => ({ value: refKey(option.ref), label: option.label }))]}
                onChange={(key) => {
                  const chosen = options.find((option) => refKey(option.ref) === key)?.ref;
                  // The computer's default is instead of an order, never a place in one.
                  onChange(chosen === undefined ? [] : order.length === 0 ? [chosen] : order.map((each, at) => (at === index ? chosen : each)));
                }}
                className={`${FIELD} min-w-0 flex-1`}
              />
              {several && current !== undefined && (
                <>
                  <button type="button" className={ICON_BUTTON_SM} aria-label={`Move ${accountName(current.name)} up`} disabled={index === 0} onClick={() => onChange(movedBy(order, index, -1))}>
                    <Icon name="chevronDown" className="size-4 rotate-180" />
                  </button>
                  <button type="button" className={ICON_BUTTON_SM} aria-label={`Move ${accountName(current.name)} down`} disabled={index === order.length - 1} onClick={() => onChange(movedBy(order, index, 1))}>
                    <Icon name="chevronDown" className="size-4" />
                  </button>
                  <button type="button" className={ICON_BUTTON_SM} aria-label={`Remove ${accountName(current.name)}`} onClick={() => onChange(order.filter((_, at) => at !== index))}>
                    <Icon name="close" className="size-4" />
                  </button>
                </>
              )}
            </div>
          );
        })}
        {order.length > 0 && order.length < CLAUDE_ACCOUNT_LIMITS.per_agent && free.length > 0 && (
          <button type="button" className={`${QUIET_BUTTON} self-start`} onClick={() => onChange([...order, free[0]!.ref])}>
            <Icon name="plus" className="size-3.5" />
            Add another account
          </button>
        )}
      </div>
      {unusable.length > 0 && (
        <p className={`col-span-full text-xs ${ALERT_TEXT}`}>
          {unusable.join(" ")} {order.length === unusable.length ? `${runtime === CLAUDE ? "Its messages" : "Those reviews"} wait, and no other account is used instead.` : ""}
        </p>
      )}
      {notes.map((note) => (
        <p key={note} className={`col-span-full ${NOTE}`}>
          {note}
        </p>
      ))}
    </>
  );
}
