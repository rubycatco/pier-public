/**
 * The card a settled multi-model discussion, Task review or consult leaves in its conversation (`MessageDto.panel`, T-1229),
 * drawn from its structure rather than its text (T-1231): what the models read and what they could not, then each
 * model's position and what would flip it, or a review's open findings with their reproductions first.
 * Loaded only where such a card is shown (`PanelRow.tsx`).
 */

import { createContext, use, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { consultRunLine, type ConsultSubjectDto, type PanelConclusionDto, type PanelFindingDto, type PanelModelRunDto } from "@pier/shared/protocol";

import { Markdown } from "../messages/Markdown.tsx";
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
import { ALERT_TEXT, CHIP, Icon, LINK, QUIET_BUTTON, RuntimeIcon, TONE } from "./bits.tsx";
import { keepReadingPlace, type PendingFold } from "./FoldToggle.tsx";
import { useSession } from "./session.ts";
import { PlaceLink } from "./TaskLink.tsx";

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
        className="@container mt-1 max-w-[55rem] min-w-0 rounded-xl bg-white px-3 py-2.5 text-sm ring-1 ring-ink-200 ring-inset dark:bg-ink-800/70 dark:ring-ink-700/60"
      >
        {panel.subject.kind === "question" ? (
          <ConsultResult panel={panel} subject={panel.subject} />
        ) : (
          <PanelResult panel={panel} title={title} source={sourceView(panel.kind, panel.subject)} />
        )}
      </article>
    </FoldResized>
  );
}

function PanelResult({ panel, title, source }: { readonly panel: PanelConclusionDto; readonly title: string; readonly source: SourceView }) {
  const badge = cardBadge(panel);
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
      <p data-panel-summary className="mt-2 leading-snug break-words text-ink-900 dark:text-ink-100">
        {cardSummary(panel)}
      </p>
      {panel.kind === "discuss" ? (
        <DiscussAnswers models={panel.models} />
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

/** `On #general:12 · Guide D-2 v63`, `Diff rubycatco/pier abc1234..def5678 · PR #81`, and what the result cannot be taken for. */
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
    <PlaceLink href={sourceHref(source, me.handle)} data-pier-ref={source.ref} className={`${LINK} min-w-0 font-mono text-[11px] wrap-anywhere`}>
      {source.text}
    </PlaceLink>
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

/** Each model's answer side by side when the card is wide, one under the other when not. */
function DiscussAnswers({ models }: { readonly models: readonly PanelModelRunDto[] }) {
  return (
    <div className="mt-2.5 grid gap-2 @2xl:grid-cols-2">
      {models.map((run) => (
        <section
          key={run.id}
          aria-label={`${panelRuntimeName(run.runtime)}'s answer`}
          data-panel-model={run.runtime}
          data-panel-model-status={run.status}
          className="min-w-0 rounded-lg bg-ink-50 px-2.5 py-2 ring-1 ring-ink-200/70 ring-inset dark:bg-ink-900/40 dark:ring-ink-700/60"
        >
          <h4 className="text-xs">
            <ModelName run={run} />
          </h4>
          {run.status === "completed" ? (
            <>
              {run.position != null && run.position !== "" && (
                <Labelled label="Position" data="position">
                  {run.position}
                </Labelled>
              )}
              {run.flip_condition != null && run.flip_condition !== "" && (
                <Labelled label="Would change its mind if" data="flip">
                  {run.flip_condition}
                </Labelled>
              )}
              {run.body != null && run.body !== "" && (
                <Fold show="Show analysis" hide="Hide analysis">
                  <Markdown text={run.body} />
                </Fold>
              )}
            </>
          ) : (
            <p data-panel-reason className={`mt-1 break-words ${NOTE}`}>
              {absenceReason(run)}
            </p>
          )}
        </section>
      ))}
    </div>
  );
}

function Labelled({ label, data, children }: { readonly label: string; readonly data: string; readonly children: ReactNode }) {
  return (
    <div className="mt-1.5" data-panel-field={data}>
      <p className={LABEL}>{label}</p>
      <p className="leading-snug break-words text-ink-900 dark:text-ink-100">{children}</p>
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
      <p data-panel-advisory className={`mt-2.5 border-t border-ink-100 pt-2 dark:border-ink-700/60 ${NOTE}`}>
        Advisory only: a model read this statically. It does not replace a named reviewer's sign-off or your approval.
      </p>
    </>
  );
}

/** The server's summary already names the asker and advisors and quotes the question's first line. */
function ConsultResult({ panel, subject }: { readonly panel: PanelConclusionDto; readonly subject: ConsultSubjectDto }) {
  const summary = (
    <p data-panel-summary className="min-w-0 leading-snug wrap-anywhere text-ink-900 dark:text-ink-100">
      {panel.status === "failed" && <span className={`${CHIP} ${TONE.amber} mr-1.5`}>Failed</span>}
      {panel.summary}
    </p>
  );
  return (
    <>
      <Fold show="Show the question" hide="Hide the question" row={{ lead: summary, label: "Question" }}>
        <div data-panel-question>
          <Markdown text={subject.question} />
          {subject.files?.map((file, index) => (
            <p key={index} className={`${NOTE} wrap-anywhere`}><code>{file.name}</code> · {file.length} characters</p>
          ))}
          <p className={`mt-1 ${NOTE}`}>Advisors only see what the agent sends them.</p>
        </div>
      </Fold>
      <ul aria-label="Advisors" className="mt-2 space-y-2">
        {panel.models.map((run) => {
          const name = run.advisor ?? panelRuntimeName(run.runtime);
          const line = (
            <div className="flex min-w-0 items-start gap-1.5">
              <RuntimeIcon runtime={run.runtime} className="mt-0.5 size-3.5 shrink-0" />
              <p data-panel-consult-line className={`min-w-0 wrap-anywhere ${NOTE}`}>{consultRunLine(run)}</p>
            </div>
          );
          return (
            <li key={run.id} data-panel-model={run.runtime} data-panel-model-status={run.status}>
              {run.status === "completed" && run.body ? (
                <Fold show={`Show ${name}'s answer`} hide={`Hide ${name}'s answer`} row={{ lead: line, label: "Answer" }}>
                  <Markdown text={run.body} />
                </Fold>
              ) : line}
            </li>
          );
        })}
      </ul>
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

/**
 * A part of the card shown on request. Opening it keeps its button where it was on the screen, also at the end of the
 * list, which would otherwise follow the new end past the text that opened (as `MessageBody` does).
 */
function Fold({ show, hide, row, children }: {
  readonly show: string;
  readonly hide: string;
  readonly row?: { readonly lead: ReactNode; readonly label: string };
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const pending = useRef<PendingFold | undefined>(undefined);
  const resized = use(FoldResized);
  useLayoutEffect(() => {
    const fold = pending.current;
    if (fold === undefined) return;
    pending.current = undefined;
    keepReadingPlace(button.current, fold);
    resized?.();
  }, [open, resized]);
  const toggle = (): void => {
    pending.current = open ? { kind: "collapse" } : { kind: "expand", topBefore: button.current?.getBoundingClientRect().top };
    setOpen(!open);
  };
  return (
    <div className={row ? undefined : "mt-1.5"}>
      <div className={row ? "flex items-start justify-between gap-2" : undefined}>
        {row?.lead}
        <button ref={button} type="button" aria-expanded={open} aria-controls={id} aria-label={open ? hide : show}
          onClick={toggle} className={`${QUIET_BUTTON} ${row ? "-mr-2 shrink-0" : "-ml-2"}`}>
          <Icon name="chevronDown" className={`size-3.5 text-ink-400 transition-transform ${open ? "rotate-180" : ""}`} />
          {row?.label ?? (open ? hide : show)}
        </button>
      </div>
      {open && (
        <div id={id} className="mt-1 min-w-0 text-sm">
          {children}
        </div>
      )}
    </div>
  );
}
