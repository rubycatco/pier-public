/**
 * `Review` in a Task's header (T-1231): asks a model of another family than the Task's assignee for a static review of
 * the Task's committed code, one of its open pull requests, or a plan (`POST /api/tasks/:ref/review`, T-1229), and
 * turns `review=pr` on or off. While a review runs the button says so and starts nothing more; its card lands in the
 * workroom.
 */

import { Popover } from "@base-ui/react/popover";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState, type FormEvent } from "react";

import type { TaskDto, UpdateTaskBody } from "@pier/shared/protocol";

import { panelRequestKey } from "../panels/livePanels.ts";
import {
  eachPrLabels,
  mayStartReview,
  openPrs,
  chosenPr,
  planReference,
  repoOfPr,
  reviewBody,
  reviewingLabel,
  reviewsEachPr,
  taskRepos,
  type ReviewSubject,
} from "../panels/reviewRequest.ts";
import { ALERT_TEXT, FIELD, FIELD_HELP, GROUP_LABEL, INLINE_QUIET_BUTTON, PRIMARY_BUTTON, Working } from "./bits.tsx";
import { POP, SURFACE } from "./kit.tsx";
import { Select } from "./kitSelect.tsx";
import { messageOf, useSession } from "./session.ts";

export function TaskReview({
  task,
  busy,
  change,
}: {
  readonly task: TaskDto;
  readonly busy: boolean;
  change(body: UpdateTaskBody): Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const active = task.active_panel ?? null;
  if (active !== null) {
    const label = reviewingLabel(active);
    return (
      <span data-task-reviewing={active.runtime} className="inline-flex min-w-0 items-center gap-1.5 text-xs text-ink-700 dark:text-ink-300">
        <Working label={label} />
        <span className="truncate">{label}</span>
      </span>
    );
  }
  if (!mayStartReview(task)) return null;
  const automatic = reviewsEachPr(task);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        type="button"
        disabled={busy}
        data-task-review-trigger
        title={automatic ? "Each new pull request is reviewed by another model (review=pr)." : undefined}
        className={`${INLINE_QUIET_BUTTON} -my-1`}
      >
        Review
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="z-50 outline-none" sideOffset={4} align="start">
          <Popover.Popup aria-label={`Review ${task.ref}`} className={`${SURFACE} ${POP} w-[min(24rem,calc(100vw-1.5rem))] p-3 text-sm`}>
            {open && <ReviewForm task={task} busy={busy} change={change} onStarted={() => setOpen(false)} />}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function ReviewForm({
  task,
  busy,
  change,
  onStarted,
}: {
  readonly task: TaskDto;
  readonly busy: boolean;
  change(body: UpdateTaskBody): Promise<boolean>;
  onStarted(): void;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const prs = openPrs(task);
  const repos = taskRepos(task);
  // Code and pull requests are read from the Task's worktrees: with none yet, only a plan can be reviewed.
  const [subject, setSubject] = useState<ReviewSubject>(repos.length === 0 ? "plan" : "code");
  // By whole name: the list may change while the form is open, and what is sent is what the form shows.
  const [prLabel, setPrLabel] = useState(prs[0]?.label);
  const [repo, setRepo] = useState(repos[0]?.path);
  const pr = chosenPr(prs, prLabel);
  const [planText, setPlanText] = useState("");
  const [problem, setProblem] = useState<string>();
  const [starting, setStarting] = useState(false);
  // One key for this form: a second press, or a retry after a lost answer, starts the review once.
  const [key] = useState(panelRequestKey);
  const name = useId();
  const automatic = reviewsEachPr(task);

  const choiceNow = { subject, pr: prLabel, repo };
  const ready = subject === "plan" ? planText.trim() !== "" : reviewBody(choiceNow, { prs, repos }, key) !== undefined;

  const start = (event: FormEvent): void => {
    event.preventDefault();
    let plan: string | undefined;
    if (subject === "plan") {
      const parsed = planReference(planText, task.ref);
      if ("problem" in parsed) {
        setProblem(parsed.problem);
        return;
      }
      plan = parsed.plan;
    }
    const body = reviewBody({ ...choiceNow, plan }, { prs, repos }, key);
    if (body === undefined) return;
    setProblem(undefined);
    setStarting(true);
    api
      .reviewTask(task.ref, body)
      .then(() => {
        void queries.invalidateQueries({ queryKey: ["tasks"] });
        onStarted();
      })
      .catch((failure: unknown) => {
        setProblem(messageOf(failure));
        setStarting(false);
      });
  };

  // Its folder name alone would not say what it picks: the word stays beside it.
  const repoPicker = repos.length > 1 && (
    <span className="ml-6 flex max-w-[calc(100%-1.5rem)] min-w-0 items-center gap-1.5 self-start text-xs text-ink-600 dark:text-ink-300">
      <span aria-hidden="true">Repository</span>
      <Select
        key={repos.map((each) => each.path).join(" ")}
        label="Repository to review"
        value={repo}
        options={repos.map((each) => ({ value: each.path, label: each.label }))}
        onChange={setRepo}
        className="max-w-full"
      />
    </span>
  );

  // With several repositories the server needs one named. A pull request the reader picks starts the picker on its
  // repository when that is clear, else on none, so that the reader picks; what is sent is what the picker shows.
  const pickPr = (label: string | undefined): void => {
    setPrLabel(label);
    if (repos.length > 1) setRepo(repoOfPr(repos, chosenPr(prs, label), prs));
  };

  const pick = (value: ReviewSubject): void => {
    setSubject(value);
    if (value === "pr") pickPr(pr?.label ?? (prs.length === 1 ? prs[0]!.label : undefined));
  };

  const choice = (value: ReviewSubject, label: string, hint?: string, unavailable = false) => (
    <label className={`flex items-start gap-2 ${unavailable ? "opacity-60" : "cursor-pointer"}`}>
      <input
        type="radio"
        name={name}
        value={value}
        checked={subject === value}
        disabled={unavailable}
        onChange={() => pick(value)}
        className="mt-1"
      />
      <span className="min-w-0">
        <span className="block font-medium text-ink-900 dark:text-ink-100">{label}</span>
        {hint !== undefined && <span className="block text-xs wrap-anywhere text-ink-600 dark:text-ink-300">{hint}</span>}
      </span>
    </label>
  );

  return (
    <div className="flex flex-col gap-2.5">
      <form onSubmit={start} className="flex flex-col gap-2">
        <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={starting}>
          <legend className={`${GROUP_LABEL} mb-1.5`}>Review {task.ref} by a model of another family</legend>
          {repos.length === 0
            ? choice("code", "Its committed code", `${task.ref} has no worktree yet, so it has no code to review.`, true)
            : choice("code", "Its committed code", "The diff of its worktree's branch against its base.")}
          {subject === "code" && repoPicker}
          {(prs.length > 0 || subject === "pr") && repos.length > 0 && (
            <>
              {prs.length === 1 && (subject !== "pr" || pr !== undefined)
                ? choice("pr", `Pull request #${prs[0]!.number}`, prs[0]!.label)
                : choice("pr", "A pull request", prs.length === 0 ? `${task.ref} has no open pull request now.` : undefined)}
              {subject === "pr" && prs.length > 0 && (prs.length > 1 || pr === undefined) && (
                <Select
                  // A new list is a new Select: Base UI otherwise picks an option of its own when the one shown goes away.
                  key={prs.map((each) => each.label).join(" ")}
                  label="Pull request to review"
                  value={pr?.label}
                  options={prs.map((each) => ({ value: each.label, label: each.label }))}
                  onChange={pickPr}
                  className="ml-6 max-w-[calc(100%-1.5rem)] self-start"
                />
              )}
              {subject === "pr" && pr !== undefined && repoPicker}
            </>
          )}
          {choice("plan", "A plan")}
          {subject === "plan" && (
            <input
              aria-label="Plan to review"
              value={planText}
              onChange={(event) => setPlanText(event.target.value)}
              placeholder={`D-12 or ${task.ref}:5`}
              autoComplete="off"
              spellCheck={false}
              autoFocus
              className={`${FIELD} ml-6`}
            />
          )}
        </fieldset>
        <span className="flex items-center gap-2">
          <button type="submit" disabled={busy || starting || !ready} className={PRIMARY_BUTTON}>
            {starting ? "Starting…" : "Start review"}
          </button>
        </span>
        {problem !== undefined && (
          <p role="alert" className={`text-xs break-words ${ALERT_TEXT}`}>
            {problem}
          </p>
        )}
        <p className={FIELD_HELP}>
          Advisory only: the model reads the material without running tests, and its card does not replace a named reviewer or your
          approval.
        </p>
      </form>
      <div className="border-t border-hairline pt-2">
        <label className="flex cursor-pointer items-start gap-2">
          <input
            type="checkbox"
            checked={automatic}
            disabled={busy}
            onChange={(event) => void change({ labels: eachPrLabels(event.target.checked) })}
            className="mt-1"
          />
          <span className="min-w-0">
            <span className="block font-medium text-ink-900 dark:text-ink-100">Review each new pull request</span>
            <span className="block text-xs text-ink-600 dark:text-ink-300">
              Another model reviews each new push to an open pull request of {task.ref} (label <code className="font-mono">review=pr</code>).
            </span>
          </span>
        </label>
      </div>
    </div>
  );
}
