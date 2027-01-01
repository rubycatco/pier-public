/** Live models on the Runs page, with transcripts and stop controls for the owner. */

import { useState } from "react";

import type { LivePanelRunDto } from "@pier/shared/protocol";
import { CHIP, INLINE_QUIET_BUTTON, LINK, LIST_PANEL, TONE, Working, SECTION_TITLE } from "@pier/design/bits";

import { byPanel, livePanelHeading, panelRunLabels, panelRunName, panelRuntimeName, stopNote } from "../panels/livePanels.ts";
import { hashForConversation } from "../routes.ts";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { formatTime } from "../time.ts";
import { Transcript } from "./RunTranscript.tsx";
import { useSession } from "./session.ts";
import { StopButton } from "./StopButton.tsx";
import { PlaceLink } from "./TaskLink.tsx";

export function PanelRunsSection({ runs }: { readonly runs: readonly LivePanelRunDto[] }) {
  if (runs.length === 0) return null;
  const heading = livePanelHeading(runs);
  return (
    <section aria-label={heading}>
      <div className="flex items-center gap-2">
        <h2 className={SECTION_TITLE}>{heading}</h2>
        <span className={`${CHIP} ${TONE.neutral}`}>{runs.length}</span>
      </div>
      <ul className={`mt-2 ${LIST_PANEL}`}>
        {byPanel(runs).map((run) => (
          <PanelRunRow key={run.id} run={run} live={runs} />
        ))}
      </ul>
    </section>
  );
}

function PanelRunRow({ run, live }: { readonly run: LivePanelRunDto; readonly live: readonly LivePanelRunDto[] }) {
  const { api, me } = useSession();
  const owner = me.kind === "human" && me.role === "owner";
  const [open, setOpen] = useState(false);
  const name = run.called_as ?? panelRuntimeName(run.runtime);
  const what = panelRunName(run);
  const labels = panelRunLabels(run, name);
  const main = (
    <>
      <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm break-words">
        <RuntimeIcon runtime={run.runtime} className="size-3.5" />
        <span className="font-semibold text-ink-900 dark:text-ink-100">{name}</span>
        {run.model !== null && <span className="font-mono text-[11px] text-ink-500 dark:text-ink-400">{run.model}</span>}
        <Working label={labels.atWork} />
        <span className={`${CHIP} ${TONE.active}`}>{what}</span>
        {run.conversation === null ? (
          <span className="text-ink-500 dark:text-ink-400">in a conversation you cannot see</span>
        ) : (
          <span className="min-w-0 break-words">
            {"in "}
            <PlaceLink className={LINK} href={hashForConversation(run.conversation)}>
              {run.task_ref ?? run.conversation.target}
            </PlaceLink>
          </span>
        )}
      </p>
      <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-ink-600 dark:text-ink-400">
        {run.activity != null && run.activity !== "" && (
          <span className="min-w-0 truncate font-mono text-ink-600 dark:text-ink-300" title={run.activity}>
            {run.activity}
          </span>
        )}
        <span>
          on <span className="font-medium text-ink-800 dark:text-ink-200">{run.runner_name}</span>, started {formatTime(run.started_at)}
        </span>
        {owner && (
          <button type="button" className={`${INLINE_QUIET_BUTTON} -my-1`} aria-expanded={open} onClick={() => setOpen((now) => !now)}>
            {open ? "Hide transcript" : "Transcript"}
          </button>
        )}
      </p>
    </>
  );
  return (
    <li data-panel-run={run.id} data-panel-run-kind={run.kind} className="px-3.5 py-2.5">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        {owner ? (
          <StopButton
            label="Stop"
            ariaLabel={labels.stop}
            confirm={`Stop ${name} now`}
            confirmNote={stopNote(run, live)}
            stop={() => api.stopRun(run.id)}
          >
            {main}
          </StopButton>
        ) : (
          <div className="min-w-0 flex-1">{main}</div>
        )}
      </div>
      {open && (
        <div className="mt-2.5">
          <Transcript runId={run.id} />
        </div>
      )}
    </li>
  );
}
