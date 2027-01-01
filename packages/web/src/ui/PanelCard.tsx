/**
 * The card a settled Task review or call of executors leaves in its conversation (`MessageDto.panel`, T-1229), drawn from its
 * structure rather than its text (T-1231): what the models read and what they could not, then a review's open findings with
 * their reproductions first. Of executors (`pier exec`, T-2544), what each concluded, its time and cost, its report, and for
 * the owner its transcript (T-2597).
 * Loaded only where such a card is shown (`PanelRow.tsx`).
 */

import { createContext, use, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import type { ExecSubjectDto, PanelConclusionDto, PanelFindingDto, PanelModelRunDto } from "@pier/shared/protocol";
import { ALERT_TEXT, CHIP, Icon, QUIET_BUTTON, TONE, INSET, PANEL } from "@pier/design/bits";

import { ApiError } from "../api/client.ts";
import { Markdown } from "../messages/Markdown.tsx";
import { execRunFacts, partsOfReport, reportLead, transcriptMissing } from "../panels/execCard.ts";
import { panelRuntimeName } from "../panels/livePanels.ts";
import {
  absenceReason,
  cardBadge,
  cardSummary,
  cardTitle,
  FINDING_BASIS,
  FINDING_TONE,
  runStatusBadge,
  sourceHref,
  sourceView,
  type Badge,
  type SourceRef,
  type SourceView,
} from "../panels/panelCard.ts";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { keepReadingPlace, type PendingFold } from "./FoldToggle.tsx";
import { useSession } from "./session.ts";
import { RefStub } from "./RefStub.tsx";
import { TranscriptView, useRunLogs } from "./RunTranscript.tsx";

const LABEL = "text-xs font-semibold text-ink-600 dark:text-ink-300";
const NOTE = "text-xs leading-5 text-ink-600 dark:text-ink-300";

/** Told when a fold of the card opens or closes, so that the list keeps the reader's place (`onUserBodyResize`). */
const FoldResized = createContext<(() => void) | undefined>(undefined);

export function PanelCard({ panel, onResize }: { readonly panel: PanelConclusionDto; readonly onResize?: (() => void) | undefined }) {
  const title = cardTitle(panel);
  return (
    <FoldResized value={onResize}>
      <article
        aria-label={title}
        data-panel-card={panel.kind}
        data-panel-id={panel.panel_id}
        className={`${PANEL} @container mt-1 max-w-[55rem] min-w-0 px-3 py-2.5 text-sm`}
      >
        <PanelResult panel={panel} title={title} source={sourceView(panel.kind, panel.subject)} />
      </article>
    </FoldResized>
  );
}

function PanelResult({ panel, title, source }: { readonly panel: PanelConclusionDto; readonly title: string; readonly source: SourceView }) {
  const badge = cardBadge(panel);
  const summary = cardSummary(panel);
  return (
    <>
      <header className="space-y-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {badge !== undefined && <BadgeChip badge={badge} data-panel-verdict={badge.label} />}
          <span className="font-semibold text-ink-900 dark:text-ink-50">{title}</span>
        </p>
        <SourceLine source={source} />
        {source.warnings.map((warning) => (
          <p key={warning} role="note" data-panel-warning className="flex items-start gap-1.5 text-xs leading-5 font-medium text-amber-800 dark:text-amber-300">
            <Icon name="alert" className="mt-0.5 size-3.5" />
            <span className="min-w-0 break-words">{warning}</span>
          </p>
        ))}
        {source.unfetched.length > 0 && (
          <p data-panel-unfetched className={`${NOTE} break-words`}>
            <span className="font-medium">Not fetched:</span> {source.unfetched.join(", ")}
            <span className="text-ink-500 dark:text-ink-400"> (the models ran without tools or network)</span>
          </p>
        )}
      </header>
      {summary !== "" && (
        <p data-panel-summary className="mt-2 leading-snug break-words text-ink-900 dark:text-ink-100">
          {summary}
        </p>
      )}
      {panel.subject.kind === "exec" ? (
        <CalledModels models={panel.models} subject={panel.subject} />
      ) : (
        <ReviewResult panel={panel} />
      )}
    </>
  );
}

function BadgeChip({ badge, ...rest }: { readonly badge: Badge; readonly "data-panel-verdict"?: string }) {
  return (
    <span {...rest} className={`${CHIP} ${TONE[badge.tone]}`}>
      {badge.label}
    </span>
  );
}

/** `Plan T-42:5 · Guide D-2 v63`, `Diff rubycatco/pier abc1234..def5678 · PR #81`, and what the result cannot be taken for. */
function SourceLine({ source }: { readonly source: SourceView }) {
  return (
    <p data-panel-source className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-ink-600 dark:text-ink-300">
      <span>{source.lead}</span>
      {source.ref !== undefined && <SourceLink source={source.ref} />}
      {source.parts.map((part, index) => (
        <span
          key={part}
          className={`min-w-0 wrap-anywhere ${index === 0 && source.ref === undefined ? "font-medium text-ink-800 dark:text-ink-100" : "font-mono text-[11px]"}`}
        >
          {index > 0 && <span aria-hidden="true" className="mr-1.5 font-sans text-ink-400">·</span>}
          {part}
        </span>
      ))}
      {source.guide !== undefined && (
        <span>
          <span aria-hidden="true" className="mr-1.5 text-ink-400">·</span>
          Guide <SourceLink source={source.guide} />
        </span>
      )}
      {source.limits.map((limit) => (
        <span key={limit} data-panel-limit className={`${CHIP} ${TONE.neutral}`}>
          {limit}
        </span>
      ))}
    </p>
  );
}

function SourceLink({ source }: { readonly source: SourceRef }) {
  const { me } = useSession();
  return (
    <RefStub text={source.text} live href={sourceHref(source, me.handle)} />
  );
}

function ModelName({ run }: { readonly run: PanelModelRunDto }) {
  const status = runStatusBadge(run.status);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <RuntimeIcon runtime={run.runtime} className="size-3.5" />
      <span className="font-semibold text-ink-900 dark:text-ink-50">{panelRuntimeName(run.runtime)}</span>
      {run.model !== null && <span className="min-w-0 font-mono text-[11px] break-all text-ink-500 dark:text-ink-400">{run.model}</span>}
      {status !== undefined && <BadgeChip badge={status} />}
    </span>
  );
}

/** What was asked, then each executor. */
function CalledModels({ models, subject }: { readonly models: readonly PanelModelRunDto[]; readonly subject: ExecSubjectDto }) {
  return (
    <>
      <Fold show="Show what was asked" hide="Hide what was asked">
        <div data-panel-question>
          <Markdown text={subject.ask} />
        </div>
      </Fold>
      <ul aria-label="Executors" className="mt-2 space-y-2">
        {models.map((run) => <CalledModel key={run.id} run={run} />)}
      </ul>
    </>
  );
}

/**
 * An executor by its full name, after the one that the channel's guide gives it when it was called by that: how it ended,
 * what it concluded, and its report, also a part of one, on request. The owner, who alone may read it, can open what it did
 * on the way there too, however it ended.
 */
function CalledModel({ run }: { readonly run: PanelModelRunDto }) {
  const { me } = useSession();
  const owner = me.kind === "human" && me.role === "owner";
  // One at a time: a long report would stand between the button and the transcript it opened.
  const fold = useFolds<"report" | "transcript">();
  const full = run.name ?? panelRuntimeName(run.runtime);
  const name = run.called_as ?? full;
  const status = runStatusBadge(run.status);
  const { text: report, pictures } = partsOfReport(run.body);
  const lead = reportLead(report);
  const hasReport = report.trim() !== "";
  return (
    <li data-panel-model={run.runtime} data-panel-model-status={run.status} className={`${INSET} min-w-0 px-2.5 py-2`}>
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
        <RuntimeIcon runtime={run.runtime} className="size-3.5" />
        <span className="min-w-0 font-semibold wrap-anywhere text-ink-900 dark:text-ink-50">{name}</span>
        {name !== full && <span data-panel-full-name className="min-w-0 font-mono text-[11px] wrap-anywhere text-ink-500 dark:text-ink-400">{full}</span>}
        {status !== undefined && <BadgeChip badge={status} />}
        <span data-panel-facts className="text-ink-500 dark:text-ink-400">{execRunFacts(run)}</span>
      </p>
      {run.status !== "completed" && <p data-panel-reason className={`mt-1 wrap-anywhere ${NOTE}`}>Not checked: {absenceReason(run)}</p>}
      {lead !== "" && <p data-panel-lead className="mt-1 leading-snug wrap-anywhere text-ink-900 dark:text-ink-100">{lead}</p>}
      {pictures !== "" && (
        <div data-panel-pictures className="mt-1.5">
          <Markdown text={pictures} chat />
        </div>
      )}
      {(hasReport || owner) && (
        <div className="mt-1.5 -ml-2 flex flex-wrap">
          {hasReport && <FoldButton fold={fold} part="report" what={run.status === "completed" ? "report" : "unfinished report"} of={name} />}
          {owner && <FoldButton fold={fold} part="transcript" what="transcript" of={name} />}
        </div>
      )}
      <FoldContent fold={fold} part="report">
        <Markdown text={report} />
      </FoldContent>
      <FoldContent fold={fold} part="transcript">
        <EndedTranscript run={run} name={name} />
      </FoldContent>
    </li>
  );
}

/**
 * What an executor said and ran, in a box that scrolls by itself: it can be many times as long as the conversation. The
 * box has its full height while the transcript is on its way. At the end of the list it would otherwise open below the
 * window, when it takes the place of a report that is longer.
 */
function EndedTranscript({ run, name }: { readonly run: PanelModelRunDto; readonly name: string }) {
  const logs = useRunLogs(run.id, false);
  const missing = transcriptMissing(run, logs.data?.total, logs.error instanceof ApiError ? logs.error.code : undefined);
  const resized = use(FoldResized);
  // It comes after the fold has opened, and makes the card longer once more.
  const answered = logs.data !== undefined || logs.error !== null;
  useLayoutEffect(() => {
    if (answered) resized?.();
  }, [answered, resized]);
  if (missing !== undefined) return <p data-panel-transcript-missing className={NOTE}>{missing}</p>;
  return (
    <div role="group" tabIndex={0} aria-label={`What ${name} did`} data-panel-transcript className={`${INSET} max-h-[45dvh] overflow-y-auto px-2.5 py-2 ${answered ? "" : "min-h-[45dvh]"}`}>
      <TranscriptView runId={run.id} logs={logs} live={false} />
    </div>
  );
}

/** Keep the scope question and open findings visible. Recorded and resolved findings and the analysis start folded. */
function ReviewResult({ panel }: { readonly panel: PanelConclusionDto }) {
  const open = panel.open_findings ?? [];
  const recorded = panel.recorded_findings ?? [];
  const resolved = panel.resolved_findings ?? [];
  const scope = panel.scope_question;
  return (
    <>
      <ul aria-label="Reviewers" className="mt-2 space-y-1 text-xs">
        {panel.models.map((run) => (
          <li key={run.id} data-panel-model={run.runtime} data-panel-model-status={run.status} className="min-w-0">
            <ModelName run={run} />
            {run.status !== "completed" && <p data-panel-reason className={`mt-0.5 break-words ${NOTE}`}>{absenceReason(run)}</p>}
          </li>
        ))}
      </ul>
      {scope !== undefined && (
        <p role="note" data-panel-scope className={`mt-2.5 flex items-start gap-1.5 text-xs leading-5 font-medium ${ALERT_TEXT}`}>
          <Icon name="alert" className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 wrap-anywhere">
            Round {scope.round} raised new blocking issues. Before fixing more, ask @{scope.ask} whether to narrow the scope.
          </span>
        </p>
      )}
      {open.length > 0 && (
        <section aria-label="Open findings" className="mt-2.5">
          <h4 className={LABEL}>Open findings ({open.length})</h4>
          <ol className="mt-1 space-y-2">
            {open.map((finding) => (
              <Finding key={finding.id} finding={finding} />
            ))}
          </ol>
        </section>
      )}
      {recorded.length > 0 && (
        <Fold show={`Recorded, not blocking (${recorded.length})`} hide="Hide recorded findings">
          <ol aria-label="Recorded findings" className="space-y-2">
            {recorded.map((finding) => (
              <Finding key={finding.id} finding={finding} />
            ))}
          </ol>
        </Fold>
      )}
      {resolved.length > 0 && (
        <Fold show={`Show what was resolved since the last review (${resolved.length})`} hide="Hide what was resolved">
          <ol aria-label="Resolved findings" className="space-y-2">
            {resolved.map((finding) => (
              <Finding key={finding.id} finding={finding} />
            ))}
          </ol>
        </Fold>
      )}
      {panel.models.map((run) =>
        run.status === "completed" && run.body != null && run.body !== "" ? (
          <Fold key={run.id} show={`Show ${panelRuntimeName(run.runtime)}'s analysis`} hide="Hide the analysis">
            <Markdown text={run.body} />
          </Fold>
        ) : null,
      )}
      <p data-panel-advisory className={`mt-2.5 border-t border-hairline pt-2 ${NOTE}`}>
        Advisory only: a model read this statically. It does not replace a named reviewer's sign-off or your approval.
      </p>
    </>
  );
}

function Finding({ finding }: { readonly finding: PanelFindingDto }) {
  return (
    <li data-panel-finding={finding.id} data-panel-finding-status={finding.status} className="flex min-w-0 gap-2">
      <span className={`${CHIP} ${TONE[FINDING_TONE[finding.status]]} mt-px shrink-0 self-start font-mono`}>{finding.id}</span>
      <div className="min-w-0 flex-1">
        <p className="leading-snug break-words text-ink-900 dark:text-ink-100">{finding.summary}</p>
        {(finding.basis || finding.citation) && (
          <p data-panel-citation className={`mt-1 wrap-anywhere ${NOTE}`}>
            {finding.basis && <span className="font-semibold">{FINDING_BASIS[finding.basis]}</span>}
            {finding.basis && finding.citation && " · "}
            {finding.citation}
          </p>
        )}
        {finding.repro != null && finding.repro !== "" && (
          <p className="mt-1 text-xs">
            <span className="font-medium text-ink-600 dark:text-ink-300">Repro </span>
            <code data-panel-repro className="rounded bg-ink-100 px-1 py-px font-mono text-[11px] break-all text-ink-800 dark:bg-ink-900 dark:text-ink-200">
              {finding.repro}
            </code>
          </p>
        )}
        {finding.evidence != null && finding.evidence !== "" && (
          <p className={`mt-1 break-words ${NOTE}`}>{finding.evidence}</p>
        )}
      </div>
    </li>
  );
}

interface Folds<Part extends string> {
  /** The part that is open: opening another closes it. */
  readonly open: Part | undefined;
  readonly id: string;
  readonly toggle: (part: Part, button: HTMLElement) => void;
}

/**
 * Parts of the card shown on request, one at a time. Opening one keeps its button where it was on the screen, also at the
 * end of the list, which would otherwise follow the new end past the text that opened (as `MessageBody` does).
 */
function useFolds<Part extends string>(): Folds<Part> {
  const [open, setOpen] = useState<Part>();
  const id = useId();
  const pressed = useRef<{ readonly button: HTMLElement; readonly fold: PendingFold } | undefined>(undefined);
  const resized = use(FoldResized);
  useLayoutEffect(() => {
    if (pressed.current === undefined) return;
    const { button, fold } = pressed.current;
    pressed.current = undefined;
    keepReadingPlace(button, fold);
    resized?.();
  }, [open, resized]);
  const toggle = (part: Part, button: HTMLElement): void => {
    const closes = open === part;
    pressed.current = { button, fold: closes ? { kind: "collapse" } : { kind: "expand", topBefore: button.getBoundingClientRect().top } };
    setOpen(closes ? undefined : part);
  };
  return { open, id, toggle };
}

function FoldContent<Part extends string>({ fold, part, children }: { readonly fold: Folds<Part>; readonly part: Part; readonly children: ReactNode }) {
  if (fold.open !== part) return null;
  return (
    <div id={`${fold.id}${part}`} className="mt-1 min-w-0 text-sm">
      {children}
    </div>
  );
}

function FoldChevron({ open }: { readonly open: boolean }) {
  return <Icon name="chevronDown" className={`size-3.5 text-ink-400 transition-transform ${open ? "rotate-180" : ""}`} />;
}

/** `Show report`, beside others of its kind under the name it is of, which only its accessible name repeats. */
function FoldButton<Part extends string>({ fold, part, what, of }: { readonly fold: Folds<Part>; readonly part: Part; readonly what: string; readonly of: string }) {
  const open = fold.open === part;
  const label = `${open ? "Hide" : "Show"} ${what}`;
  return (
    <button type="button" aria-expanded={open} aria-controls={`${fold.id}${part}`} aria-label={`${label} of ${of}`}
      onClick={(event) => fold.toggle(part, event.currentTarget)} className={QUIET_BUTTON}>
      <FoldChevron open={open} />
      {label}
    </button>
  );
}

/** A fold with a line of its own. */
function Fold({ show, hide, children }: { readonly show: string; readonly hide: string; readonly children: ReactNode }) {
  const fold = useFolds<"all">();
  const open = fold.open !== undefined;
  return (
    <div className="mt-1.5">
      <button type="button" aria-expanded={open} aria-controls={`${fold.id}all`} onClick={(event) => fold.toggle("all", event.currentTarget)}
        className={`${QUIET_BUTTON} -ml-2`}>
        <FoldChevron open={open} />
        {open ? hide : show}
      </button>
      <FoldContent fold={fold} part="all">{children}</FoldContent>
    </div>
  );
}
