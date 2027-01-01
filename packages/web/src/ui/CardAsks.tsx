import type { TaskDto } from "@pier/shared/protocol";

import { waitAge } from "../tasks/liveLabels.ts";
import type { AskLine } from "../tasks/taskLine.ts";
import { requestKeyForTask, shortenPullRequestLinks, splitWaitingPrompt, waitingHeading } from "../tasks/waitingPrompt.ts";
import { RequestText } from "./RequestText.tsx";
import { WhoText } from "./Who.tsx";

/** What a Task asks several others (`askLines`), on its line in a list of work: whom, and what. */
export function LineAsks({ asks, phone }: { readonly asks: readonly AskLine[]; readonly phone: boolean }) {
  return asks.map(({ request, of, text }) => (
    <span key={request} className={phone ? "line-clamp-2" : "block truncate"} title={text}><b className="font-medium">{of}</b> {text}</span>
  ));
}

/** On a Board card of a Task that asks several things (`asksOf`): each on its own, what it asks the reader first. */
export function CardAsks({ asks, mine, now }: { readonly asks: readonly TaskDto[]; readonly mine: readonly TaskDto[]; readonly now: number }) {
  return (
    <ul data-card-asks={asks.length} className="flex min-w-0 flex-col gap-2">
      {[...mine, ...asks.filter((ask) => !mine.includes(ask))].map((ask) => {
        const yours = mine.includes(ask);
        // Keep the full text of actions the server would carry out on approval (DESIGN.md §4.5).
        const whole = ask.waiting_action != null;
        const { headline } = splitWaitingPrompt(ask.waiting_note, { whole });
        const text = headline ?? ask.waiting_questions?.[0]?.text;
        const age = waitAge(ask, now);
        return (
          <li key={requestKeyForTask(ask)} className="min-w-0">
            <p className={`flex items-baseline justify-between gap-2 text-xs font-semibold ${yours ? "text-you" : "text-ink-600 dark:text-ink-300"}`}>
              <WhoText text={waitingHeading(ask)} className="min-w-0 break-words" />
              {age && <span className="shrink-0 font-mono tabular-nums"><span className="sr-only">Waiting for </span>{age}</span>}
            </p>
            {text && (
              <div className={`mt-0.5 min-w-0 text-[13px] leading-5 break-words [&_a]:relative [&_a]:z-10 ${whole ? "" : "line-clamp-2"} ${yours ? "text-ink-800 dark:text-ink-100" : "text-ink-700 dark:text-ink-200"}`}>
                <RequestText task={ask} text={shortenPullRequestLinks(text)} deferMedia deferBlocks />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
