import type { ActivityRowView } from "../activityFeed.ts";
import { Markdown } from "../messages/Markdown.tsx";
import { hashForTarget, isPlainLeftClick, navigateHash } from "../routes.ts";
import { ChannelIcon, formatTime, Icon, OUTLINE_BUTTON, QUIET_BUTTON, UnreadBadge, Working } from "./bits.tsx";
import { AllContextButton } from "./decisionContextOpen.tsx";
import { LaterMenuSlot } from "./LazyLater.tsx";
import { widePaneLayout } from "./PaneContext.ts";
import { useSession } from "./session.ts";
import { WaitingOptionButtons } from "./WaitingOptions.tsx";

interface RequestRowProps {
  readonly row: ActivityRowView;
  readonly compact: boolean;
  readonly backHref: string;
  onRegisterRow(target: string, element: HTMLAnchorElement | null): void;
  onOpenTask(href: string, opener: HTMLElement | null): void;
}

/** An urgent request's hairline ring, with its tint (T-699): no bar down an edge (packages/web/AGENTS.md「Look」). */
const URGENT_ROW = "ring-1 ring-signal-300 ring-inset dark:ring-signal-800";

/** An urgent request's label and why, as its agent put it (T-699). */
function UrgentLine({ why, compact }: { readonly why: string; readonly compact: boolean }) {
  return (
    <span className={`flex items-start gap-1.5 text-[13px] leading-[18px] font-semibold text-signal-800 dark:text-signal-200 ${compact ? "mt-0.5" : "mt-1.5"}`}>
      <span className="shrink-0 rounded bg-signal-700 px-1.5 text-[11px] leading-[18px] text-white dark:bg-signal-300 dark:text-ink-950">Urgent</span>
      <span className={compact ? "truncate" : "line-clamp-2 break-words"}>{why}</span>
    </span>
  );
}

/** Keep sources and one-tap answers outside the link that opens the Task. */
export function ActivityRequestRow({ row, compact, backHref, onRegisterRow, onOpenTask }: RequestRowProps) {
  const { taskDrafts } = useSession();
  const { request, target } = row;
  // A Doc's comments for the reader; a mention in its Discussion opens like any conversation.
  const doc = row.kind === "doc" && row.discussion !== true;
  const conversation = row.kind === "chat" || row.kind === "thread" || row.discussion === true;
  const quick = compact ? undefined : request?.quick;
  const note = compact ? undefined : request?.note;
  const pr = note ? undefined : request?.pr;
  const action = doc ? "Comments" : request?.action ?? (conversation ? "Reply" : "Open");
  const prompt = doc ? row.title : (request ? request.prompt : row.previewBody) ?? row.title;
  // A conversation without a topic is named by its target alone, which the row already shows.
  const untitled = row.title === target || `#${row.title}` === target;
  const detail = doc ? "Comment for you" : row.title === prompt || untitled ? row.locator : row.title;
  const status = row.chips.filter((chip) => chip.tone === "sea").map((chip) => chip.label).join(" · ");
  const info = [row.fullTitle, row.locator, status].filter(Boolean).join(" · ");
  // Asked as urgent by its agent (T-699): first in the list, larger, tinted, with why.
  const urgent = request?.urgent ?? null;

  return (
    <li
      data-request-target={target}
      data-urgent={urgent === null ? undefined : true}
      className={`group relative transition-colors ${urgent === null ? "" : URGENT_ROW} ${
        row.selected ? "bg-ink-100 dark:bg-ink-800" : urgent === null ? "hover:bg-ink-50 dark:hover:bg-ink-800/60" : "bg-signal-50/70 hover:bg-signal-50 dark:bg-signal-950/30 dark:hover:bg-signal-950/50"
      }`}
    >
      <div className="flex items-center gap-2 pr-2.5 @[34rem]:gap-3 @[34rem]:pr-4">
        <a
          href={row.href}
          ref={(element) => onRegisterRow(target, element)}
          title={info}
          data-pane-link
          data-activity-target={target}
          data-activity-kind={row.kind}
          aria-current={row.selected ? "true" : undefined}
          onClick={(event) => {
            if (!isPlainLeftClick(event)) return;
            // A mention or a direct message opens its conversation at the link's own address.
            if (conversation) return;
            if (doc && widePaneLayout()) return;
            event.preventDefault();
            if (doc) navigateHash(row.href, "push", { activityComments: target, fromActivity: backHref });
            else onOpenTask(hashForTarget(target), event.currentTarget);
          }}
          className={`flex min-w-0 flex-1 gap-2 pl-2.5 outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-signal-500 focus-visible:after:ring-inset @[34rem]:gap-3 @[34rem]:pl-4 ${
            compact ? "min-h-[45px] items-center py-1" : note ? "items-center pt-3" : "min-h-16 items-baseline py-3"
          }`}
        >
          <span
            title={request?.since ? formatTime(request.since) : undefined}
            className={`flex shrink-0 items-center text-[11px] font-semibold whitespace-nowrap text-ink-500 tabular-nums @[34rem]:text-xs dark:text-ink-400 ${note ? "" : "w-11 justify-end @[34rem]:w-14"}`}
          >
            {request?.age ? (
              <span className="group-first:text-signal-700 dark:group-first:text-signal-300">
                <span className="sr-only">Waiting for </span>{request.age}
              </span>
            ) : <Icon name={row.kind === "doc" ? "docs" : row.kind === "thread" ? "thread" : row.kind === "chat" ? "at" : "task"} />}
          </span>
          <span className={`min-w-0 max-w-3xl flex-1 ${compact ? "" : "@4xl:max-w-[min(48rem,50cqw-3.5rem)]"}`}>
            {!note && (
              <span className={`font-semibold text-ink-950 dark:text-white ${
                compact
                  ? "block truncate text-sm leading-[19px]"
                  : urgent === null
                    ? "line-clamp-2 text-[15px] leading-[21px] break-words"
                    : "line-clamp-3 text-base leading-[22px] break-words @[34rem]:text-[17px] @[34rem]:leading-6"
              }`}>
                {prompt}
              </span>
            )}
            <span className={`flex items-center gap-1.5 text-xs leading-4 text-ink-500 dark:text-ink-400 ${compact || note ? "" : "mt-1"}`}>
              {row.isPrivate && <><ChannelIcon kind="private" className="size-3 shrink-0" /><span className="sr-only">Private channel</span></>}
              <span className="shrink-0 font-mono text-[11px]">{target}</span>
              {(note || (pr && action !== "Answer")) && (
                <span className={action === "Review" ? "shrink-0 font-semibold text-signal-700 dark:text-signal-300" : "shrink-0"}>{action}</span>
              )}
              {row.workingLabel && <Working label={row.workingLabel} />}
              <span className="truncate">
                {request?.asker && `· @${request.asker} `}
                {request?.questions ? `· ${request.questions} ${request.questions === 1 ? "question" : "questions"} ` : null}
                {detail && `· ${detail} `}
                {status && `· ${status}`}
              </span>
              <UnreadBadge unread={row.unread} />
            </span>
            {urgent !== null && !note && <UrgentLine why={urgent} compact={compact} />}
          </span>
          {note ? (
            <span className={`${OUTLINE_BUTTON} ml-auto shrink-0 gap-1 px-2`}>Open Task<Icon name="next" className="size-3.5" /></span>
          ) : !pr && (
            <span className={`ml-auto inline-flex shrink-0 items-center text-xs font-semibold ${
              action === "Review" ? "text-signal-700 dark:text-signal-300" : "text-ink-600 dark:text-ink-300"
            }`}>
              {action}<Icon name="next" className="size-3.5" />
            </span>
          )}
        </a>
        {pr && (
          <a
            className="relative flex min-h-11 shrink-0 items-center"
            href={pr.href}
            title={pr.href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${pr.label} on GitHub for ${target}`}
          >
            <span className={`${OUTLINE_BUTTON} gap-1 px-1.5 text-[11px] @[34rem]:px-2 @[34rem]:text-xs`}>
              {pr.label} <span aria-hidden>↗</span>
            </span>
          </a>
        )}
        {row.laterTarget && <LaterMenuSlot target={row.laterTarget} name={target} />}
      </div>
      {urgent !== null && note && (
        <div className="relative mt-2 max-w-3xl px-2.5 @[34rem]:px-4">
          <UrgentLine why={urgent} compact={false} />
        </div>
      )}
      {note && (
        <div className={`request-prose ${urgent === null ? "" : "request-prose-urgent"} mt-1.5 max-w-3xl px-2.5 @[34rem]:px-4 [&_:is(a,button,pre,table)]:relative ${quick || row.kind === "task" ? "" : "pb-3"}`}>
          <Markdown text={note} tldr deferMedia deferBlocks />
        </div>
      )}
      {note && !quick && row.kind === "task" && (
        <div className="relative flex w-fit max-w-full px-2.5 pt-1.5 pb-3 @[34rem]:px-4">
          <AllContextButton taskRef={target} className="-ml-2" />
        </div>
      )}
      {quick && (
        <div className="relative flex w-fit max-w-full flex-wrap gap-1.5 px-2.5 pt-2 pb-3 @[34rem]:px-4">
          <WaitingOptionButtons key={quick.task.waiting_event_id} task={quick.task} options={quick.options} compact />
          <button
            type="button"
            className={QUIET_BUTTON}
            onClick={(event) => {
              taskDrafts.chooseDecision(target, "answer", quick.task.waiting_event_id);
              onOpenTask(hashForTarget(target), event.currentTarget);
            }}
          >
            Other…
          </button>
          {row.kind === "task" && <AllContextButton taskRef={target} />}
        </div>
      )}
    </li>
  );
}
