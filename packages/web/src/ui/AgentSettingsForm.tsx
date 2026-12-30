/**
 * An agent's settings form, the one form both Manage → Agents and the agent's details page open (T-840): its
 * description, computer, runtime, model, effort and role, saved with one `PATCH /api/agents/:handle`. And the avatar
 * button that opens the portrait picker. Only the owner edits an agent; the server refuses anyone else.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type FormEvent, type ReactNode } from "react";

import {
  AGENT_DESCRIPTION_MAX_LENGTH,
  AGENT_RUNTIMES,
  type ActorsResponse,
  type AgentDetailsResponse,
  type ManagedAgentDto,
  type ManagedAgentsResponse,
  type RunnerDto,
} from "@pier/shared/protocol";
import { ALERT_TEXT, Icon, FIELD, PRIMARY_BUTTON, QUIET_BUTTON, type AvatarSize } from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";
import { Select } from "@pier/design/kitSelect";

import { runtimeCaveat, runtimeName } from "../agents/agentDetails.ts";
import { effortAfterModelChange, effortChoices, modelChoices } from "../agents/modelChoices.ts";
import { agentChange, agentSettings } from "../manage/agentSettings.ts";
import { descriptionLength, descriptionTooLong } from "../manage/agentDescription.ts";
import { patchQueryData } from "../sync/queryRefresh.ts";
import { Avatar } from "./Avatar.tsx";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { AccountsField } from "./AgentClaudeAccounts.tsx";
import { AvatarPickerDialog } from "./AvatarPicker.tsx";
import { useCompositionTracker, useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { LABEL, NOTE, useRefresh } from "./ManageShared.tsx";
import { messageOf, useSession } from "./session.ts";

export const RUNTIME_OPTIONS = AGENT_RUNTIMES.map((runtime) => ({
  value: runtime as string,
  label: runtimeName(runtime),
  icon: <RuntimeIcon runtime={runtime} className="size-4" />,
}));

/** The fields of an agent's form, in columns of one width (T-717). */
export const FORM_GRID = "grid grid-cols-1 gap-x-3 gap-y-3 sm:grid-cols-2 lg:grid-cols-3";
/** The same, in a narrow pane: columns by the width of an `@container` around it, not of the window. */
export const PANE_FORM_GRID = "grid grid-cols-1 gap-x-3 gap-y-3 @md:grid-cols-2";
/** One labelled field in `FORM_GRID`. */
export const FORM_FIELD = "flex min-w-0 flex-col gap-1";
const GRID_SELECT = `${FIELD} w-full`;

/**
 * The form, mounted while it is open: it starts from the agent as it is then, so a change cancelled before is not
 * carried into the next. Cancel, Escape or unmounting sends nothing; a failed Save keeps what was typed.
 */
export function AgentSettingsForm({
  agent,
  description: descriptionNow,
  runners,
  grid = FORM_GRID,
  className,
  escapeLayer = false,
  before,
  actions,
  onSaved,
  onCancel,
}: {
  readonly agent: ManagedAgentDto;
  /** Its description now; the form keeps the one it opened with, and a Save sends one only when the owner changed it (T-746). */
  readonly description: string | null;
  readonly runners: readonly RunnerDto[];
  readonly grid?: string;
  readonly className?: string;
  /**
   * Whether Escape anywhere closes the form, not only inside it: on the details page, where Escape would otherwise
   * close the pane. Popups and an IME composing take Escape first.
   */
  readonly escapeLayer?: boolean;
  /** Shown first in the form, such as the agent's channels in Manage. */
  readonly before?: ReactNode;
  /** More buttons after Save and Cancel, given whether a Save is under way. */
  readonly actions?: (busy: boolean) => ReactNode;
  onSaved(): void;
  onCancel(): void;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const refresh = useRefresh();
  const [opened] = useState(() => agentSettings(agent, descriptionNow));
  const [runtime, setRuntime] = useState(opened.runtime);
  const [model, setModel] = useState(opened.model);
  const [effort, setEffort] = useState(opened.effort);
  // Track the chosen computer by id even if its name changes while the form is open.
  const [runnerId, setRunnerId] = useState(opened.runnerId);
  const chosenRunner = runners.find((r) => r.id === runnerId);
  const [role, setRole] = useState(opened.role);
  const [description, setDescription] = useState(opened.description);
  const [accounts, setAccounts] = useState(opened.accounts);
  const [busy, setBusy] = useState(false);
  const composition = useCompositionTracker();
  useEscapeLayer(escapeLayer && !busy, onCancel, "overlay");

  const tooLong = descriptionTooLong(description);
  const movingComputer = chosenRunner !== undefined && chosenRunner.id !== opened.runnerId;
  const switchingRuntime = runtime !== "" && runtime !== opened.runtime;

  const save = (event: FormEvent): void => {
    event.preventDefault();
    const change = agentChange(opened, { runtime, model, effort, role, description, accounts }, chosenRunner);
    if (change.if_runtime !== undefined && change.if_runtime !== agent.runtime) {
      reportFailure(`@${agent.handle} was not changed`, "The runtime changed elsewhere. Reopen the form to choose a model or effort for the new runtime.");
      return;
    }
    if (Object.keys(change).length === 0) return onSaved();
    setBusy(true);
    api.updateAgent(agent.handle, change)
      .then(
        (updated) => {
          // Patch cached settings immediately so reopening the form before the batched refresh settles sees what was saved.
          patchQueryData<ManagedAgentsResponse>(queries, ["manage", "agents"], () => updated);
          const saved = updated.agents.find((each) => each.handle === agent.handle);
          patchQueryData<AgentDetailsResponse>(queries, ["runs", "agent", agent.handle], (current) => {
            if (current === undefined) return current;
            return {
              ...current,
              agent: {
                ...current.agent,
                ...(saved === undefined
                  ? {}
                  : {
                      runtime: saved.runtime,
                      model: saved.model,
                      effort: saved.effort,
                      runner_name: saved.runner_name,
                      ...(saved.role !== undefined ? { role: saved.role } : {}),
                    }),
                ...(change.description !== undefined ? { description: change.description } : {}),
              },
            };
          });
          patchQueryData<ActorsResponse>(queries, ["actors"], (current) => {
            if (current === undefined || !current.actors.some((actor) => actor.handle === agent.handle)) return current;
            return {
              ...current,
              actors: current.actors.map((actor) =>
                actor.handle !== agent.handle
                  ? actor
                  : {
                      ...actor,
                      ...(saved === undefined
                        ? {}
                        : {
                            runtime: saved.runtime,
                            ...(saved.role !== undefined ? { role: saved.role } : {}),
                          }),
                      ...(change.description !== undefined ? { description: change.description } : {}),
                    },
              ),
            };
          });
          refresh();
          onSaved();
        },
        (error: unknown) => reportFailure(`@${agent.handle} was not changed`, messageOf(error)),
      )
      .finally(() => setBusy(false));
  };

  return (
    <form
      aria-label={`Settings of @${agent.handle}`}
      className={`space-y-4 ${className ?? ""}`}
      onSubmit={save}
      onKeyDown={(event) => {
        // Escape that confirms an IME candidate in the description, or closes a dropdown, is not a Cancel.
        if (
          event.key === "Escape" &&
          !event.defaultPrevented &&
          !busy &&
          !composition.isComposingKey(event.nativeEvent)
        ) {
          event.preventDefault();
          onCancel();
        }
      }}
    >
      {before}

      <div className={FORM_FIELD}>
        <span className="flex items-baseline justify-between gap-2">
          <span className={LABEL}>Description</span>
          <span className={`${NOTE} tabular-nums ${tooLong ? ALERT_TEXT : ""}`}>
            {descriptionLength(description)}/{AGENT_DESCRIPTION_MAX_LENGTH}
          </span>
        </span>
        <textarea
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          onCompositionStart={composition.onCompositionStart}
          onCompositionEnd={composition.onCompositionEnd}
          onKeyUp={composition.onKeyUp}
          onBlur={composition.onBlur}
          rows={3}
          placeholder="What it is for. Shown in pier actors, member lists and here."
          aria-invalid={tooLong}
          aria-label={`Description of @${agent.handle}`}
          className={`${FIELD} w-full resize-y py-1.5`}
        />
      </div>

      <div className={grid}>
        <div className={FORM_FIELD}>
          <span className={LABEL}>Computer</span>
          <Select
            label={`Computer of @${agent.handle}`}
            value={runnerId}
            options={runners.map((r) => ({ value: r.id, label: r.name }))}
            onChange={setRunnerId}
            className={GRID_SELECT}
          />
        </div>
        <div className={FORM_FIELD}>
          <span className={LABEL}>Runtime</span>
          <Select
            label={`Runtime of @${agent.handle}`}
            value={runtime}
            options={RUNTIME_OPTIONS}
            onChange={(chosen) => {
              // The old runtime's model and effort mean nothing to another: back to the agent's own when it returns.
              setRuntime(chosen);
              setModel(chosen === opened.runtime ? opened.model : null);
              setEffort(chosen === opened.runtime ? opened.effort : null);
            }}
            className={GRID_SELECT}
          />
        </div>
        <ModelFields
          of={`@${agent.handle}`}
          runner={chosenRunner}
          runtime={runtime}
          model={model}
          effort={effort}
          account={(accounts[0] ?? chosenRunner?.claude_accounts?.default_account)?.name}
          onModel={setModel}
          onEffort={setEffort}
        />
        <div className={FORM_FIELD}>
          <span className={LABEL}>Role</span>
          <Select
            label={`Role of @${agent.handle}`}
            value={role}
            options={[
              { value: "member", label: "Member" },
              { value: "admin", label: "Admin" },
            ]}
            onChange={(value) => setRole(value === "admin" ? "admin" : "member")}
            className={GRID_SELECT}
          />
        </div>
        <AccountsField handle={agent.handle} runtime={runtime} runner={chosenRunner} opened={opened.accounts} order={accounts} onChange={setAccounts} />
      </div>

      {movingComputer && (
        <p className={NOTE}>
          Moving @{agent.handle} to <span className="font-medium">{chosenRunner.name}</span> starts its sessions anew there;
          refused while a Run is actively in a turn.
        </p>
      )}

      {switchingRuntime && (
        <p className={NOTE}>
          Switching @{agent.handle} to <span className="font-medium">{runtimeName(runtime)}</span> starts its sessions
          anew; its past Runs stay with {runtimeName(opened.runtime)}. Refused while a Run is actively in a turn.
        </p>
      )}

      {role === "admin" && (
        <p className={NOTE}>
          An admin agent creates and renames channels, adds and removes members (owners excepted), binds guides,
          and sets what other agents watch, in the channels it can see. Each change is recorded in the channel.
          This guards against mistakes; it is no security boundary between agents on one computer.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={PRIMARY_BUTTON} disabled={busy || tooLong}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        {actions?.(busy)}
      </div>
    </form>
  );
}

/**
 * An agent's model and effort, chosen from what its runtime on the chosen computer offers. Choosing another model
 * keeps the effort only when that model takes it too. Each is one cell of `FORM_GRID`.
 */
export function ModelFields({
  of,
  runner,
  runtime,
  model,
  effort,
  account,
  onModel,
  onEffort,
}: {
  /** Whose they are, for the dropdowns' labels. */
  readonly of: string;
  readonly runner: RunnerDto | undefined;
  readonly runtime: string;
  readonly model: string | null;
  readonly effort: string | null;
  /** The Claude account it uses first; undefined for the computer's own sign-in. */
  readonly account?: string | undefined;
  onModel(model: string | null): void;
  onEffort(effort: string | null): void;
}) {
  const models = modelChoices(runner, runtime, model, account);
  const efforts = effortChoices(runner, runtime, model, effort, account);
  return (
    <>
      <div className={FORM_FIELD}>
        <span className={LABEL}>Model</span>
        <Select
          label={`Model of ${of}`}
          value={model}
          options={models.options}
          onChange={(chosen) => {
            onModel(chosen);
            onEffort(effortAfterModelChange(runner, runtime, chosen, effort, account));
          }}
          className={GRID_SELECT}
        />
      </div>
      <div className={FORM_FIELD}>
        <span className={LABEL}>Effort</span>
        <Select label={`Effort of ${of}`} value={effort} options={efforts.options} onChange={onEffort} className={GRID_SELECT} />
      </div>
      {[models.note ?? efforts.note, runtimeCaveat(runtime)].map(
        (note) =>
          note !== undefined && (
            <p key={note} className={`col-span-full ${NOTE}`}>
              {note}
            </p>
          ),
      )}
    </>
  );
}

/** The agent's avatar as a button that opens the portrait picker, with a pencil on its corner. */
export function AgentAvatarButton({
  handle,
  seed,
  size,
  runtime,
}: {
  readonly handle: string;
  readonly seed: string | null | undefined;
  readonly size: AvatarSize;
  readonly runtime?: string | null;
}) {
  const [choosing, setChoosing] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        type="button"
        ref={button}
        className="group/avatar relative shrink-0 pointer-coarse:after:absolute pointer-coarse:after:-inset-2"
        aria-label={`Change avatar for @${handle}`}
        title="Change avatar"
        onClick={() => setChoosing(true)}
      >
        <Avatar handle={handle} agent size={size} seed={seed} runtime={runtime} />
        <span className={`absolute -right-1 ${runtime ? "-top-1" : "-bottom-1"} rounded-full bg-paper p-0.5 text-ink-950 ring-1 ring-line group-hover/avatar:bg-ink-950 group-hover/avatar:text-paper dark:text-ink-50 dark:group-hover/avatar:bg-ink-50`}>
          <Icon name="pencil" className="size-2.5" />
        </span>
      </button>
      {choosing && (
        <AvatarPickerDialog
          open
          onClose={() => setChoosing(false)}
          finalFocus={button}
          agent={{ handle, saved: seed ?? null }}
        />
      )}
    </>
  );
}
