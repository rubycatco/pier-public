/**
 * Which model writes a Task (T-2629, D-385 §4): beside who has it in the Task's header, and in the New Task form once
 * somebody has it. The assignee's own is what there is without a choice, so it is said quietly. The list is asked for only
 * when somebody chooses, and holds what the server gives and nothing else (`tasks/taskModel.ts`).
 */

import { Popover } from "@base-ui/react/popover";
import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState, type FormEvent } from "react";

import type { TaskDto, TaskModelDto, UpdateTaskBody } from "@pier/shared/protocol";
import { ALERT, FIELD, FIELD_HELP, FIELD_LABEL, GROUP_LABEL, Icon, INLINE_QUIET_BUTTON, PRIMARY_BUTTON } from "@pier/design/bits";
import { POP, SURFACE } from "@pier/design/kit";
import { Select } from "@pier/design/kitSelect";

import { modelText } from "../agents/modelWords.ts";
import type { TaskModelsOf } from "../api/client.ts";
import { isClosed } from "../tasks/board.ts";
import { groupOf, modelGroups, modelInHeader, pickIn } from "../tasks/taskModel.ts";
import { ModelName } from "./ModelName.tsx";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { messageOf, useActors, useSession } from "./session.ts";

const iconOf = (runtime: string) => <RuntimeIcon runtime={runtime} className="size-3.5" />;

/** The model and its effort, out of what the server offers; null is the assignee's own. */
export function ModelFields({ of, whose, value, onChange, disabled, takesFocus = false }: {
  readonly of: TaskModelsOf;
  /** `keel's`. */
  readonly whose: string;
  readonly value: TaskModelDto | null;
  onChange(value: TaskModelDto | null): void;
  readonly disabled: boolean;
  /** They stand where the button was that opened them. */
  readonly takesFocus?: boolean;
}) {
  const { api } = useSession();
  const offered = useQuery({ queryKey: ["task-models", of], queryFn: () => api.taskModels(of), staleTime: 0 });
  const fields = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (takesFocus) fields.current?.querySelector("button")?.focus();
  }, [takesFocus]);

  const { data } = offered;
  if (data === undefined && offered.isError) {
    return (
      <p role="alert" className={ALERT}>
        The models could not be read: {messageOf(offered.error)}{" "}
        <button type="button" className={INLINE_QUIET_BUTTON} onClick={() => void offered.refetch()}>Try again</button>
      </p>
    );
  }
  const groups = modelGroups(data?.models ?? []);
  const group = value === null ? undefined : groupOf(groups, value.name);
  const ownOffered = data?.own_offered !== false;
  // Undefined while what is chosen is not on the list: nothing stands for it there but a line that asks to pick.
  const chosen = value === null ? (ownOffered ? null : undefined) : group?.key;
  const own = data?.own ?? undefined;
  return (
    <div className="space-y-1.5">
      <div ref={fields} className="flex flex-wrap items-end gap-2">
        {/* On the narrowest phone the effort goes below, so that a name is read whole. */}
        <div className="min-w-44 flex-1 space-y-1.5">
          <span className={FIELD_LABEL}>Model</span>
          <Select
            label="Model"
            value={chosen}
            options={[
              ...(chosen === undefined ? [{ value: undefined, label: data === undefined && value !== null ? modelText(value) : "Pick a model" }] : []),
              ...(ownOffered ? [{ value: null, label: own === undefined ? `${whose} own` : `${whose} own (${modelText(own)})`, icon: own && iconOf(own.runtime) }] : []),
              ...groups.map(({ key, label, runtime }) => ({ value: key, label, icon: iconOf(runtime) })),
            ]}
            onChange={(key) => {
              const picked = groups.find((each) => each.key === key);
              if (picked !== undefined) onChange(pickIn(picked, value?.effort ?? own?.effort));
              else if (key === null) onChange(null);
            }}
            disabled={disabled}
            className={`${FIELD} w-full`}
          />
        </div>
        {value !== null && group !== undefined && value.effort !== null && (
          <div className="w-28 shrink-0 space-y-1.5">
            <span className={FIELD_LABEL}>Effort</span>
            <Select
              label="Effort"
              value={value.name}
              options={group.choices.map((choice) => ({ value: choice.name, label: choice.effort ?? "none" }))}
              onChange={(name) => onChange(group.choices.find((choice) => choice.name === name) ?? value)}
              disabled={disabled}
              className={`${FIELD} w-full`}
            />
          </div>
        )}
      </div>
      {data === undefined ? (
        <p role="status" className={FIELD_HELP}>Reading what is offered…</p>
      ) : data.models.length === 0 ? (
        <p className={FIELD_HELP}>No computer it can be written on offers a model to choose now.</p>
      ) : (
        !ownOffered && <p className={FIELD_HELP}>{whose} own model is not offered where this Task is written.</p>
      )}
    </div>
  );
}

/** In the New Task form, right under an agent that gets the Task: whose model it is, until somebody wants another (`ModelFields`). */
export function OwnModel({ whose, disabled, onChoose }: { readonly whose: string; readonly disabled: boolean; onChoose(): void }) {
  return (
    <p className={FIELD_HELP}>
      {whose} own model{" "}
      <button type="button" aria-label="Change the model" className={INLINE_QUIET_BUTTON} disabled={disabled} onClick={onChoose}>Change</button>
    </p>
  );
}

/** In the Task's header, beside who has it. */
export function TaskModel({ task, busy, atWork, change }: {
  readonly task: TaskDto;
  readonly busy: boolean;
  /** Whoever has the Task is at work on it now. */
  readonly atWork: boolean;
  change(body: UpdateTaskBody): Promise<boolean>;
}) {
  const { me } = useSession();
  const holder = useActors().data?.actors.find((actor) => actor.handle === task.assignee);
  const [open, setOpen] = useState(false);
  const mayChange = me.handle === task.assignee || (me.kind === "human" && me.role === "owner");
  const how = modelInHeader(task, { mayChange, agent: holder?.kind === "agent" });
  if (how === "none") return null;
  const { model = null, active_run: run } = task;
  if (how === "read") return model === null ? null : <ModelName model={model} />;
  const whose = task.assignee === null ? "Its assignee's" : `${task.assignee}'s`;
  return (
    <>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger
          type="button"
          disabled={busy}
          data-task-model-trigger
          aria-label={`Model of ${task.ref}: ${model?.name ?? `${whose} own model`}`}
          className={`${INLINE_QUIET_BUTTON} -my-1 max-w-full min-w-0`}
        >
          {model !== null ? (
            <ModelName model={model} />
          ) : (
            <>
              {holder?.runtime != null && iconOf(holder.runtime)}
              <span className="font-normal text-ink-500 dark:text-ink-400">own model</span>
            </>
          )}
          <Icon name="updown" className="size-3.5 shrink-0 text-ink-400" />
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner className="z-50 outline-none" sideOffset={4} align="start">
            <Popover.Popup aria-label={`Model of ${task.ref}`} className={`${SURFACE} ${POP} w-[min(24rem,calc(100vw-1.5rem))] p-3 text-sm`}>
              {open && <ModelForm task={task} model={model} whose={whose} busy={busy} atWork={atWork} change={change} onChanged={() => setOpen(false)} />}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      {run?.ending === true && !isClosed(task.status) && (
        <span role="status" data-task-model-ending className="min-w-0">
          starts once {run.model == null ? "the one before" : modelText(run.model)} finishes its turn
        </span>
      )}
    </>
  );
}

function ModelForm({ task, model, whose, busy, atWork, change, onChanged }: {
  readonly task: TaskDto;
  readonly model: TaskModelDto | null;
  readonly whose: string;
  readonly busy: boolean;
  readonly atWork: boolean;
  change(body: UpdateTaskBody): Promise<boolean>;
  onChanged(): void;
}) {
  const [value, setValue] = useState(model);
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (await change({ model: value?.name ?? null })) onChanged();
  };
  return (
    <form onSubmit={(event) => void save(event)} className="flex flex-col gap-2.5">
      <h3 className={GROUP_LABEL}>Which model writes {task.ref}</h3>
      <ModelFields of={{ task: task.ref }} whose={whose} value={value} onChange={setValue} disabled={busy} />
      {value?.name !== model?.name && (
        <>
          <p className={FIELD_HELP}>
            {atWork ? "The session at work finishes its turn. Then the new model goes on where it stopped." : "The new model takes over next turn."}
            {task.assignee !== null && ` The Task stays with ${task.assignee}.`}
          </p>
          <span>
            <button type="submit" className={PRIMARY_BUTTON} disabled={busy}>{busy ? "Changing…" : "Change model"}</button>
          </span>
        </>
      )}
    </form>
  );
}
