/**
 * A Task's labels in its header (T-898, D-169 A2): `outcome=D-n` as a link to the Doc, the others as `name=value`,
 * and a small popover to change them through `PATCH /api/tasks/:ref`. The popover offers the Doc first; a free label
 * is one disclosure further in (`tasks/labels.ts`).
 */

import { Popover } from "@base-ui/react/popover";
import { useMemo, useState, type FormEvent } from "react";

import { OUTCOME_LABEL, type TaskDto, type UpdateTaskBody } from "@pier/shared/protocol";
import { ALERT_TEXT, FIELD, FIELD_HELP, GROUP_LABEL, Icon, ICON_BUTTON_SM, INLINE_QUIET_BUTTON, OUTLINE_BUTTON, QUIET_BUTTON } from "@pier/design/bits";
import { POP, SURFACE } from "@pier/design/kit";
import { SuggestInput } from "@pier/design/kitSelect";

import { hashForDoc } from "../routes.ts";
import { docSuggestion, labelFromInput, outcomeFromInput, shownLabels } from "../tasks/labels.ts";
import { useCachedDocListTitle, useDoc, useDocs, usePinnedDocs } from "./session.ts";
import { RefStub } from "./RefStub.tsx";

/**
 * The Doc's title from cached Doc lists (`["docs", "list", ...]`) or a cached single-Doc read.
 * When `fetch` is true (a single open Task header) and no fresh list holds it once pinned Docs settle,
 * reads only that Doc (`GET /api/docs/:ref`) rather than mounting the full `/api/docs` list, and prefers
 * the newer single-Doc metadata when available.
 */
function useOutcomeDocTitle(doc: string, fetch: boolean): string | undefined {
  const listEntry = useCachedDocListTitle(doc);
  const pinnedQuery = usePinnedDocs();
  const pinnedSettled = pinnedQuery.data !== undefined || pinnedQuery.isError;
  const single = useDoc(doc, fetch && pinnedSettled && listEntry?.fresh !== true);
  const singleTitle = single.data?.doc.title;
  if (singleTitle !== undefined && (listEntry === undefined || single.dataUpdatedAt >= listEntry.updatedAt)) {
    return singleTitle;
  }
  return listEntry?.title;
}

const docTitleOf = (docs: readonly { readonly ref: string; readonly title: string }[] | undefined, doc: string): string | undefined =>
  docs?.find((each) => each.ref === doc)?.title;

/** `D-166` linking to the Doc, its title on hover; opens beside where the page can. */
export function OutcomeDocLink({
  doc,
  className,
  fetch = false,
}: {
  readonly doc: string;
  readonly className?: string;
  readonly fetch?: boolean | undefined;
}) {
  const title = useOutcomeDocTitle(doc, fetch);
  return <RefStub text={doc} href={hashForDoc(doc)} title={title === undefined ? `Part of the work of ${doc}` : `${doc} ${title}`} className={className} />;
}

const LABEL_TEXT = "font-mono text-[11px] text-ink-600 dark:text-ink-300";

export function TaskLabels({
  task,
  busy,
  change,
}: {
  readonly task: TaskDto;
  readonly busy: boolean;
  change(body: UpdateTaskBody): Promise<boolean>;
}) {
  const { outcome, others } = shownLabels(task.labels);
  const [open, setOpen] = useState(false);
  return (
    <span className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1" data-task-labels={task.ref}>
      {outcome !== undefined && (
        <span className="min-w-0">
          Part of <OutcomeDocLink doc={outcome} fetch />
        </span>
      )}
      {others.map(({ name, value }) => (
        <span key={name} className={`min-w-0 truncate ${LABEL_TEXT}`} title={`${name}=${value}`}>
          {name}={value}
        </span>
      ))}
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger type="button" disabled={busy} className={`${INLINE_QUIET_BUTTON} -my-1`}>
          {outcome === undefined ? "Add to a Doc" : "Labels"}
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner className="z-50 outline-none" sideOffset={4} align="start">
            <Popover.Popup className={`${SURFACE} ${POP} w-[min(22rem,calc(100vw-1.5rem))] p-3 text-sm`}>
              {open && <LabelEditor task={task} busy={busy} change={change} />}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </span>
  );
}

function LabelEditor({ task, busy, change }: { readonly task: TaskDto; readonly busy: boolean; change(body: UpdateTaskBody): Promise<boolean> }) {
  const { outcome, others } = shownLabels(task.labels);
  const docs = useDocs().data?.docs;
  const suggestions = useMemo(() => (docs ?? []).map(docSuggestion), [docs]);
  const [docText, setDocText] = useState("");
  const [labelText, setLabelText] = useState("");
  const [moreOpen, setMoreOpen] = useState(others.length > 0);
  const [problem, setProblem] = useState<string | null>(null);

  const chosen = outcomeFromInput(docText);
  const setLabels = async (labels: Readonly<Record<string, string | null>>): Promise<boolean> => {
    setProblem(null);
    return change({ labels });
  };
  const putInDoc = (event: FormEvent): void => {
    event.preventDefault();
    if (chosen === undefined) {
      setProblem("Name a Doc, such as D-12, or pick one.");
      return;
    }
    // What was typed stays when the server refuses it, to be tried again.
    void setLabels({ [OUTCOME_LABEL]: chosen }).then((done) => done && setDocText(""));
  };
  const addLabel = (event: FormEvent): void => {
    event.preventDefault();
    const parsed = labelFromInput(labelText);
    if (!parsed.ok) {
      setProblem(parsed.message);
      return;
    }
    void setLabels({ [parsed.name]: parsed.value }).then((done) => done && setLabelText(""));
  };

  return (
    <div className="flex flex-col gap-2.5">
      <form onSubmit={putInDoc} className="flex flex-col gap-1.5">
        <p className={GROUP_LABEL}>Part of the work of a Doc</p>
        {outcome !== undefined && (
          <p className="flex min-w-0 items-center gap-1.5">
            <OutcomeDocLink doc={outcome} />
            <span className="min-w-0 truncate text-xs text-ink-600 dark:text-ink-300">{docTitleOf(docs, outcome) ?? ""}</span>
            <button type="button" disabled={busy} onClick={() => void setLabels({ [OUTCOME_LABEL]: null })} className={`${QUIET_BUTTON} ml-auto shrink-0`}>
              Remove
            </button>
          </p>
        )}
        <span className="flex gap-1.5">
          <SuggestInput
            label={outcome === undefined ? "Doc this Task is part of" : "Another Doc this Task is part of"}
            value={docText}
            onChange={setDocText}
            suggestions={suggestions}
            placeholder={outcome === undefined ? "D-12 or a title" : "Move to D-…"}
            disabled={busy}
            className={`${FIELD} w-full flex-1`}
          />
          <button type="submit" disabled={busy || docText.trim() === ""} className={OUTLINE_BUTTON}>
            {outcome === undefined ? "Add" : "Move"}
          </button>
        </span>
        <p className={`${FIELD_HELP} mt-0 text-xs`}>The Task then counts in that Doc's progress.</p>
      </form>

      <div className="border-t border-hairline pt-2">
        {others.length > 0 && (
          <ul className="mb-1.5 flex flex-col gap-0.5">
            {others.map(({ name, value }) => (
              <li key={name} className="flex min-w-0 items-center gap-1.5">
                <span className={`min-w-0 flex-1 truncate ${LABEL_TEXT}`} title={`${name}=${value}`}>
                  {name}={value}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${name}=${value}`}
                  disabled={busy}
                  onClick={() => void setLabels({ [name]: null })}
                  className={ICON_BUTTON_SM}
                >
                  <Icon name="close" className="size-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
        {moreOpen ? (
          <form onSubmit={addLabel} className="flex gap-1.5">
            <input
              aria-label="Other label, as name=value"
              value={labelText}
              onChange={(event) => setLabelText(event.target.value)}
              placeholder="name=value"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              className={`${FIELD} w-full flex-1 font-mono`}
            />
            <button type="submit" disabled={busy || labelText.trim() === ""} className={OUTLINE_BUTTON}>
              Add
            </button>
          </form>
        ) : (
          <button type="button" onClick={() => setMoreOpen(true)} className={`${QUIET_BUTTON} -mx-2`}>
            Other label…
          </button>
        )}
      </div>
      {problem !== null && (
        <p role="alert" className={`text-xs ${ALERT_TEXT}`}>
          {problem}
        </p>
      )}
    </div>
  );
}
