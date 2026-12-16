import type { Dialog } from "@base-ui/react/dialog";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { MAX_TASK_TITLE_LENGTH, OUTCOME_LABEL } from "@pier/shared/protocol";

import { isImeComposing } from "../keyboard.ts";
import {
  buildCreateTaskBody,
  newTaskAssigneeOptions,
  newTaskHomeOptions,
  resolveNewTaskChoice,
  resolveNewTaskHome,
} from "../tasks/board.ts";
import { buildDocTaskBody, type DocTaskSource } from "../tasks/docTaskBody.ts";
import { ALERT, CHIP, FIELD, FIELD_HELP, FIELD_LABEL, Icon, PRIMARY_BUTTON, TONE } from "./bits.tsx";
import { ModalDialog, Select } from "./kit.tsx";
import { messageOf, useActors, useChannels, useSession } from "./session.ts";
import { WhoFace } from "./Who.tsx";

/**
 * A Task is made with a title and, if wanted, someone to have it and a Home channel that scopes who sees it. Opened
 * from the Board's New Task button, or over any page with `c` or the command palette (T-425), where `initialHome` is
 * the channel on screen. From a Doc (`source`, T-897): its Home, an `outcome` pill, a brief and, for a passage, the box
 * that appends the new Task's number to its line (tasks/docTaskSource.ts).
 */
export function NewTaskDialog({
  open,
  onClose,
  onCreated,
  finalFocus,
  initialHome = null,
  source,
}: {
  readonly open: boolean;
  onClose(): void;
  onCreated(ref: string, title: string): void;
  readonly finalFocus?: Dialog.Popup.Props["finalFocus"];
  readonly initialHome?: string | null | undefined;
  readonly source?: DocTaskSource | undefined;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const actors = useActors().data?.actors;
  const channelsQuery = useChannels();
  const titleInputRef = useRef<HTMLInputElement>(null);
  const pendingRefocusTitleRef = useRef(false);
  const [title, setTitle] = useState(source?.title ?? "");
  const [assignee, setAssignee] = useState<string | null>(null);
  const [home, setHome] = useState<string | null>(source === undefined ? initialHome : source.home);
  const [brief, setBrief] = useState(source?.brief ?? "");
  const [outcome, setOutcome] = useState(true);
  const [append, setAppend] = useState(source?.canAppend ?? false);
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<string>();

  useLayoutEffect(() => {
    if (!adding && pendingRefocusTitleRef.current) {
      pendingRefocusTitleRef.current = false;
      titleInputRef.current?.focus({ preventScroll: true });
    }
  }, [adding]);

  const assigneeChoices = useMemo(() => newTaskAssigneeOptions(actors ?? []), [actors]);
  const channels = channelsQuery.data?.channels;
  const homeChoices = useMemo(() => newTaskHomeOptions(channels ?? []), [channels]);
  const effectiveAssignee = resolveNewTaskChoice(assignee, assigneeChoices);
  // A private Doc's Home is the only one: shown, not chosen, so a direct conversation need not be among the channels.
  const effectiveHome =
    source?.homeFixed === true
      ? { value: source.home, options: [{ value: source.home, label: `In ${source.home ?? "everyone"}` }], unavailable: undefined }
      : resolveNewTaskHome(home, homeChoices, channels !== undefined);
  const requestBody =
    effectiveHome.unavailable !== undefined
      ? undefined
      : source === undefined
        ? buildCreateTaskBody({ title, assignee: effectiveAssignee, home: effectiveHome.value })
        : buildDocTaskBody(source, { title, assignee: effectiveAssignee, home: effectiveHome.value, brief, outcome, append });

  const add = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (requestBody === undefined || adding) return;
    setAdding(true);
    setProblem(undefined);
    try {
      const { task } = await api.createTask(requestBody);
      onCreated(task.ref, task.title);
      setTitle("");
      onClose();
      void queries.invalidateQueries({ queryKey: ["tasks"] });
      if (source !== undefined) void queries.invalidateQueries({ queryKey: ["docs", "one", source.doc] });
    } catch (error) {
      pendingRefocusTitleRef.current = true;
      setProblem(`Not added: ${messageOf(error)}`);
    } finally {
      setAdding(false);
    }
  };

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
      title={source === undefined ? "New Task" : `New Task from ${source.doc}`}
    >
      <form onSubmit={(event) => void add(event)} className="space-y-4 p-4">
        <div className="space-y-1.5">
          <label htmlFor="new-task-title" className={FIELD_LABEL}>
            Title
          </label>
          <input
            ref={titleInputRef}
            id="new-task-title"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event.nativeEvent)) {
                event.preventDefault();
              }
            }}
            maxLength={MAX_TASK_TITLE_LENGTH}
            placeholder="What is to be done"
            aria-label="Title of the new Task"
            readOnly={adding}
            className={`${FIELD} block w-full read-only:opacity-60`}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="min-w-0 space-y-1.5">
            <span className={FIELD_LABEL}>Assignee</span>
            <Select
              label="Who the new Task is for"
              value={effectiveAssignee}
              options={assigneeChoices.map((choice) => (choice.value === null ? choice : { ...choice, icon: <WhoFace handle={choice.value} /> }))}
              onChange={setAssignee}
              disabled={adding}
              className={`${FIELD} w-full`}
            />
          </div>
          <div className="min-w-0 space-y-1.5">
            <span className={FIELD_LABEL}>Home channel</span>
            <Select
              label="Home channel of the new Task"
              value={effectiveHome.value}
              options={effectiveHome.options}
              onChange={setHome}
              disabled={adding || source?.homeFixed === true}
              className={`${FIELD} w-full`}
            />
          </div>
        </div>
        {source !== undefined && (
          <>
            {source.homeFixed && <p className={FIELD_HELP}>{source.doc} is not seen by everyone, so a Task from it stays in its Home.</p>}
            <div className="space-y-1.5">
              <label htmlFor="new-task-brief" className={FIELD_LABEL}>
                Brief
              </label>
              <textarea
                id="new-task-brief"
                value={brief}
                onChange={(event) => setBrief(event.target.value)}
                rows={5}
                readOnly={adding}
                placeholder="What whoever takes the Task needs to know"
                className={`${FIELD} block w-full resize-y py-1.5 read-only:opacity-60`}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className={FIELD_LABEL}>Labels</span>
              {outcome ? (
                <span className={`${CHIP} ${TONE.neutral} gap-1 pr-0.5`}>
                  {OUTCOME_LABEL}={source.doc}
                  <button
                    type="button"
                    aria-label={`Remove the label ${OUTCOME_LABEL}=${source.doc}`}
                    onClick={() => setOutcome(false)}
                    disabled={adding}
                    className="inline-flex size-4 items-center justify-center rounded-sm hover:bg-ink-200 dark:hover:bg-ink-700"
                  >
                    <Icon name="close" className="size-3" />
                  </button>
                </span>
              ) : (
                <button type="button" onClick={() => setOutcome(true)} disabled={adding} className="text-xs text-ink-600 underline dark:text-ink-300">
                  Add {OUTCOME_LABEL}={source.doc}
                </button>
              )}
            </div>
            {source.quote !== undefined && (
              <label className={`flex items-start gap-2 text-sm ${source.canAppend ? "cursor-pointer text-ink-800 dark:text-ink-200" : "text-ink-500"}`}>
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={append && source.canAppend}
                  disabled={!source.canAppend || adding}
                  onChange={(event) => setAppend(event.target.checked)}
                />
                <span>
                  Append (T-n) to the selected line in {source.doc}
                  {!source.canAppend && (
                    <span className="block text-xs">Only on a working Doc, for text on one line, outside code, that occurs once in it.</span>
                  )}
                </span>
              </label>
            )}
          </>
        )}
        {effectiveHome.unavailable === "missing" && (
          <p role="alert" className={ALERT}>
            {effectiveHome.value} cannot be the Home of a Task. Pick another Home channel, or For everyone.
          </p>
        )}
        {problem !== undefined && (
          <p role="alert" className={ALERT}>
            {problem}
          </p>
        )}
        <div className="flex justify-end border-t border-ink-200 pt-3 dark:border-ink-700">
          <button type="submit" className={PRIMARY_BUTTON} disabled={requestBody === undefined || adding}>
            {adding ? "Adding…" : effectiveHome.unavailable === "loading" ? "Loading channels…" : "Add Task"}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
