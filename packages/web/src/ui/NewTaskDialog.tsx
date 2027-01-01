import type { Dialog } from "@base-ui/react/dialog";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { MAX_TASK_TITLE_LENGTH, OUTCOME_LABEL, type TaskResponse } from "@pier/shared/protocol";
import { ALERT, CHIP, FIELD, FIELD_HELP, FIELD_LABEL, Icon, ICON_BUTTON_SM, INLINE_QUIET_BUTTON, LINK, PRIMARY_BUTTON, TONE } from "@pier/design/bits";
import { ModalDialog, toasts } from "@pier/design/kit";
import { Select } from "@pier/design/kitSelect";

import { ApiError } from "../api/client.ts";
import type { Timeline } from "../messages/timeline.ts";
import { timelineKey } from "../messages/timelineStore.ts";
import { randomKey } from "../messages/sendAttempt.ts";
import { hashForTarget } from "../routes.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { newTaskAssigneeOptions, newTaskHomeOptions, resolveNewTaskChoice, resolveNewTaskHome } from "../tasks/board.ts";
import { channelOnScreen, creationBody, creationContext, draftFor, newDraft, resolveStart, type CreationDraft, type TaskStart } from "../tasks/newTask.ts";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { messageOf, type TaskDialogRequest, useActors, useChannels, useDoc, useSession } from "./session.ts";
import { ModelFields, OwnModel } from "./TaskModel.tsx";
import { useMediaQuery } from "./useMediaQuery.ts";
import { WhoFace } from "./Who.tsx";

function showCreated({ task, replayed }: TaskResponse) {
  const id = toasts.add({
    title: replayed ? `Already added ${task.ref}` : `Added ${task.ref}`,
    description: (
      <>
        {replayed && <span className="block">The first request succeeded. Changes made on retry were not applied.</span>}
        <a className={LINK} href={hashForTarget(task.ref)} onClick={() => toasts.close(id)}>Open {task.ref}</a> · {task.title}
      </>
    ),
  });
}

/** One form for a channel message, the Board, a Doc, or the global shortcut and command palette. */
export function NewTaskDialog(props: TaskDialogRequest & { open: boolean; onClose(): void }) {
  const { start: origin } = props;
  const channels = useChannels();
  const queries = useQueryClient();
  const [pinned, setPinned] = useState<TaskStart>();
  const target = origin.kind === "global" ? channelOnScreen(origin.place) : undefined;
  const loaded = target === undefined ? undefined : queries.getQueryData<Timeline>(timelineKey(target))?.conversation;
  const start = pinned ?? resolveStart(origin, channels.data?.channels, loaded);
  if (start === undefined) {
    return (
      <ModalDialog open={props.open} title="New Task" finalFocus={props.finalFocus} onClose={props.onClose}>
        <div className="p-4">
          {channels.isPending ? "Loading channels…" : <p role="alert" className={ALERT}>This Home is unavailable. Open the Board to choose another channel.</p>}
        </div>
      </ModalDialog>
    );
  }
  if (pinned === undefined) setPinned(start);
  return <NewTaskForm {...props} start={start} />;
}

function NewTaskForm({
  open,
  onClose,
  onCreated,
  finalFocus,
  start,
}: {
  readonly open: boolean;
  onClose(): void;
  onCreated?(ref: string): void;
  readonly finalFocus?: Dialog.Popup.Props["finalFocus"];
  readonly start: TaskStart;
}) {
  const { api, taskDrafts: { creating: newTaskDrafts }, refreshAfterMutation } = useSession();
  const actors = useActors().data?.actors;
  const channels = useChannels().data?.channels;
  const titleInputRef = useRef<HTMLInputElement>(null);
  const ime = useCompositionTracker();
  const pendingRefocusTitleRef = useRef(false);
  const scope = draftFor(start);
  const [draft, setDraft] = useState(() => newTaskDrafts.get(scope) ?? newDraft(start, randomKey()));
  const change = (patch: Partial<CreationDraft>) => {
    const next = { ...draft, ...patch };
    newTaskDrafts.set(scope, next);
    setDraft(next);
  };
  const { title, assignee, model, brief, outcome, append } = draft;
  const [choosingModel, setChoosingModel] = useState(false);
  const phone = useMediaQuery("(width < 40rem)");
  const modelOpen = choosingModel || model !== null;
  const forAgent = assignee !== null && actors?.find((actor) => actor.handle === assignee)?.kind === "agent";
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<string>();
  const source = start.kind === "doc" ? start.source : undefined;
  const message = start.kind === "message" ? start.message : undefined;
  const workRef = start.kind === "board" ? start.outcome : undefined;
  const work = useDoc(workRef ?? "", open && outcome && workRef !== undefined);
  const context = creationContext(start, draft, work.data?.doc);
  const { home, fixed, label, conflict, unresolved } = context;

  useLayoutEffect(() => {
    if (!adding && pendingRefocusTitleRef.current) {
      pendingRefocusTitleRef.current = false;
      titleInputRef.current?.focus({ preventScroll: true });
    }
  }, [adding]);

  const assigneeChoices = useMemo(() => newTaskAssigneeOptions(actors ?? []), [actors]);
  const homeChoices = useMemo(() => newTaskHomeOptions(channels ?? []), [channels]);
  const missingAssignee = resolveNewTaskChoice(assignee, assigneeChoices) !== assignee;
  const effectiveHome = home?.kind === "dm"
    ? { value: home.id, options: [...homeChoices, { value: home.id, label: `In ${home.target}` }], unavailable: undefined }
    : resolveNewTaskHome(home?.id ?? null, homeChoices, channels !== undefined, home?.target);
  const requestBody = effectiveHome.unavailable || missingAssignee ? undefined : creationBody(start, draft, context);

  const add = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (requestBody === undefined || adding) return;
    setAdding(true);
    setProblem(undefined);
    newTaskDrafts.set(scope, draft);
    try {
      const result = await api.createTask(requestBody);
      newTaskDrafts.delete(scope);
      const fresh = newDraft(start, randomKey());
      // Consecutive Tasks on the plain Board keep both choices. A filtered Board always suggests its own Home.
      if (start.kind === "board" && start.home === null && start.outcome === undefined) {
        newTaskDrafts.set(scope, { ...fresh, assignee, home: draft.home });
      }
      setDraft(fresh);
      setChoosingModel(false);
      showCreated(result);
      onCreated?.(result.task.ref);
      onClose();
      void refreshAfterMutation(
        queryPrefix("tasks"),
        ...(source === undefined ? [] : [queryPrefix("docs", "one", source.doc)]),
      );
    } catch (error) {
      pendingRefocusTitleRef.current = true;
      const refused = error instanceof ApiError && error.status >= 400 && error.status < 500;
      setProblem(refused ? `Not added: ${messageOf(error)}` : `Could not confirm creation: ${messageOf(error)}. Retry to check for an existing Task.`);
    } finally {
      setAdding(false);
    }
  };

  const homeField = (
    <div key="home" className="min-w-0 space-y-1.5">
      <span className={FIELD_LABEL}>Home channel</span>
      <Select
        label="Home channel of the new Task"
        value={effectiveHome.value}
        options={unresolved ? [{ value: effectiveHome.value, label: "Checking Home…" }] : effectiveHome.options}
        onChange={(id) => change({ home: id === null ? null : channels?.find((channel) => channel.id === id) })}
        disabled={adding || fixed || unresolved}
        className={`${FIELD} w-full`}
      />
    </div>
  );
  const modelField = forAgent && modelOpen && (
    <div key="model" className="col-span-full min-w-0">
      <ModelFields of={{ assignee }} whose={`${assignee}'s`} value={model} onChange={(chosen) => change({ model: chosen })} disabled={adding} takesFocus={choosingModel} />
    </div>
  );

  const from = start.kind === "message" ? start.reference : source?.doc;
  return (
    <ModalDialog
      open={open}
      onClose={() => {
        if (!adding) {
          setProblem(undefined);
          onClose();
        }
      }}
      initialFocus={titleInputRef}
      finalFocus={finalFocus}
      title={from === undefined ? "New Task" : `New Task from ${from}`}
      subtitle={message && (
        <span className="line-clamp-3">
          <strong>{message.by_server ? "Pier" : `@${message.sender_handle}`}</strong> · {message.content}
        </span>
      )}
    >
      <form onSubmit={(event) => void add(event)} className="space-y-4 p-4">
        <div className="space-y-1.5">
          <label htmlFor="new-task-title" className={FIELD_LABEL}>Title</label>
          <input
            ref={titleInputRef}
            id="new-task-title"
            value={title}
            onChange={(event) => change({ title: event.target.value })}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyUp={ime.onKeyUp}
            onBlur={ime.onBlur}
            onKeyDown={(event) => {
              if (event.key === "Enter" && ime.isComposingKey(event.nativeEvent)) event.preventDefault();
            }}
            maxLength={MAX_TASK_TITLE_LENGTH}
            placeholder="What is to be done"
            aria-label="Title of the new Task"
            readOnly={adding}
            className={`${FIELD} block w-full`}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="min-w-0 space-y-1.5">
            <span className={FIELD_LABEL}>Assignee</span>
            <Select
              label="Who the new Task is for"
              value={assignee}
              options={assigneeChoices.map((choice) => (choice.value === null ? choice : { ...choice, icon: <WhoFace handle={choice.value} /> }))}
              // What one agent's computer offers, another's may not.
              onChange={(value) => {
                if (value === assignee) return;
                setChoosingModel(false);
                change({ assignee: value, model: null });
              }}
              disabled={adding}
              className={`${FIELD} w-full`}
            />
            {forAgent && !modelOpen && <OwnModel whose={`${assignee}'s`} disabled={adding} onChoose={() => setChoosingModel(true)} />}
          </div>
          {/* On a phone the model comes right under who writes with it. Both are moved in the page, so that Tab follows what is seen. */}
          {phone ? [modelField, homeField] : [homeField, modelField]}
        </div>
        {missingAssignee && <p role="alert" className={ALERT}>Check the assignee. @{assignee} is unavailable.</p>}
        {effectiveHome.unavailable === "missing" ? (
          <p role="alert" className={ALERT}>{home?.target} is unavailable.{!fixed && " Choose a different Home."}</p>
        ) : unresolved ? (
          work.isError
            ? <p role="alert" className={ALERT}>Cannot check the Home of {label}. Remove the label to continue without it.</p>
            : <p className={FIELD_HELP}>Checking the Home of {label}…</p>
        ) : conflict ? (
          <p role="alert" className={ALERT}>{label} is private to {work.data?.doc.home?.target}. Remove the label to create a Task in {home?.target}.</p>
        ) : (
          <p className={FIELD_HELP}>
            {home?.kind === "private" || home?.kind === "dm" ? `Only members of ${home.target} can see this Task.` : "Everyone can see this Task."}
            {message && " Updates go to the original thread."}
          </p>
        )}
        <div className="space-y-1.5">
          <label htmlFor="new-task-brief" className={FIELD_LABEL}>Brief <span className={FIELD_HELP}>(optional)</span></label>
          <textarea
            id="new-task-brief"
            value={brief}
            onChange={(event) => change({ brief: event.target.value })}
            // One line less beside a model, so that a phone still shows the whole button below.
            rows={source ? 5 : forAgent && modelOpen ? 3 : 4}
            readOnly={adding}
            placeholder="What should the assignee know?"
            className={`${FIELD} block w-full`}
          />
        </div>
        {label !== undefined && (
          <div className="flex flex-wrap items-center gap-2">
            <span className={FIELD_LABEL}>Labels</span>
            {outcome ? (
              <span className={`${CHIP} ${TONE.neutral} gap-1`}>
                {OUTCOME_LABEL}={label}
                <button
                  type="button"
                  aria-label={`Remove the label ${OUTCOME_LABEL}=${label}`}
                  onClick={() => change({ outcome: false, home })}
                  disabled={adding}
                  className={ICON_BUTTON_SM}
                >
                  <Icon name="close" className="size-3" />
                </button>
              </span>
            ) : (
              <button type="button" onClick={() => change({ outcome: true })} disabled={adding} className={INLINE_QUIET_BUTTON}>
                Add {OUTCOME_LABEL}={label}
              </button>
            )}
          </div>
        )}
        {source?.quote !== undefined && (
          <label className={`flex items-start gap-2 text-sm ${source.canAppend ? "cursor-pointer text-ink-800 dark:text-ink-200" : "text-ink-500"}`}>
            <input
              type="checkbox"
              className="mt-0.5"
              checked={append && source.canAppend}
              disabled={!source.canAppend || adding}
              onChange={(event) => change({ append: event.target.checked })}
            />
            <span>
              Append (T-n) to the selected line in {source.doc}
              {!source.canAppend && (
                <span className="block text-xs">Only on a working Doc, for text on one line, outside code, that occurs once in it.</span>
              )}
            </span>
          </label>
        )}
        {problem !== undefined && <p role="alert" className={ALERT}>{problem}</p>}
        <div className="flex justify-end border-t border-hairline pt-3">
          <button type="submit" className={PRIMARY_BUTTON} disabled={requestBody === undefined || adding}>
            {adding ? "Adding…" : effectiveHome.unavailable === "loading" ? "Loading channels…" : "Add Task"}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
