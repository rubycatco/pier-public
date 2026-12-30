/**
 * What was approved or declined on a Task: a line for each decision, which opens in its place to the whole request and
 * what was added to the decision. Requests are often long, and the conversation under them needs the room (T-2417).
 */
import { useContext, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { TaskDecisionDto } from "@pier/shared/protocol";
import { ALERT_TEXT, Icon } from "@pier/design/bits";

import { Markdown } from "../messages/Markdown.tsx";
import { decisionHeadline, earlierDecisions } from "../tasks/decisions.ts";
import { linkNamedPullRequests } from "../tasks/waitingPrompt.ts";
import { formatFullDateTime, messageTimeParts } from "../time.ts";
import { FoldToggle } from "./FoldToggle.tsx";
import { InsetRow, InsetRowResizeContext } from "./InsetRow.tsx";
import { Who } from "./Who.tsx";

export function TaskDecisions({ decisions }: { readonly decisions: readonly TaskDecisionDto[] }) {
  const onResize = useContext(InsetRowResizeContext);
  const [all, setAll] = useState(false);
  const pressed = useRef(false);
  useLayoutEffect(() => {
    if (pressed.current) onResize?.();
  }, [all, onResize]);
  if (decisions.length === 0) return null;
  const earlier = earlierDecisions(decisions.length);
  return (
    <div className="mt-1.5 max-w-3xl min-w-0">
      {earlier > 0 && (
        <FoldToggle
          expanded={all}
          expandLabel={`Show ${earlier} earlier decisions`}
          onClick={() => {
            pressed.current = true;
            setAll(!all);
          }}
        />
      )}
      <ul aria-label="Decisions" className="grid min-w-0 gap-1">
        {decisions.slice(all ? 0 : earlier).map((each) => <li key={each.decided_at} className="min-w-0"><Decision decision={each} /></li>)}
      </ul>
    </div>
  );
}

function Decision({ decision: { decision, request, decided_by: by, decided_at: at, note } }: { readonly decision: TaskDecisionDto }) {
  const headline = useMemo(() => decisionHeadline(request), [request]);
  const approved = decision === "approved";
  const { date, clock } = messageTimeParts(at);
  const face = (
    // Where the request would get less than this, as in a narrow pane or beside a long name, the line wraps instead.
    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
      <span className="flex max-w-[55%] min-w-0 items-center gap-1">
        <Icon name={approved ? "check" : "close"} className={`mr-1 size-3.5 shrink-0 ${approved ? "text-emerald-700 dark:text-emerald-400" : ALERT_TEXT}`} />
        <Who handle={by} className="min-w-0 truncate" />
        <span className="shrink-0">{decision}</span>
      </span>
      {/* On a phone the line is tall enough for a finger, and so for two lines of text: the request takes the second. */}
      <span className="min-w-0 grow basis-32 truncate text-ink-950 max-md:order-last max-md:basis-full dark:text-ink-50">{headline}</span>
      <span className="ml-auto flex shrink-0 gap-2">
        {note !== null && <span>+ note</span>}
        <time dateTime={at} title={formatFullDateTime(at)} className="tabular-nums">{date ?? clock}</time>
      </span>
    </span>
  );
  // Nothing more to say than the line does.
  if (request === null && note === null) return <p className="flex min-w-0 px-2 py-0.5 text-xs text-ink-700 dark:text-ink-300">{face}</p>;
  return (
    <InsetRow face={face}>
      {() => (
        <div data-decision-details className="grid min-w-0 gap-2 border border-t-0 border-hairline bg-paper px-3 py-2">
          {request !== null && <div className="request-prose"><Markdown chat text={linkNamedPullRequests(request)} /></div>}
          {note !== null && (
            <div className={request === null ? "" : "border-t border-hairline pt-2"}>
              <p className="text-xs text-ink-500 dark:text-ink-400"><Who handle={by} /> added</p>
              <div className="request-prose"><Markdown chat text={note} /></div>
            </div>
          )}
        </div>
      )}
    </InsetRow>
  );
}
