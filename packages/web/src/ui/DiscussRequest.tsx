import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";

import type { TaskDto } from "@pier/shared/protocol";
import { Icon, INLINE_QUIET_BUTTON, LINK, QUIET_BUTTON } from "@pier/design/bits";

import { Markdown } from "../messages/Markdown.tsx";
import { addSent, loadEarlier, openTimeline, timelineKey } from "../messages/timelineStore.ts";
import { hashForConversation, hashForTarget, navigateHash } from "../routes.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { ASKING_PAGE, askingSeq, discussionAfter, discussionDraft, discussPlace, withDiscussion } from "../tasks/discussRequest.ts";
import { taskComposer } from "../tasks/waitingPrompt.ts";
import { Composer } from "./Composer.tsx";
import { MessageTime } from "./MessageBody.tsx";
import { showItself } from "./pageScroll.ts";
import { useKeyboardViewport, useSession } from "./session.ts";
import { TaskLink } from "./TaskLink.tsx";
import { Who } from "./Who.tsx";
import { RefStub } from "./RefStub.tsx";

export interface DiscussElsewhere {
  readonly label: string;
  readonly icon: "hash" | "lock" | "at";
  open(): void;
}

/**
 * Opens the Task's Home with its message box holding the request's address and opening, to talk it over there (T-1243).
 * The request stays as it is: nothing is answered, decided or withdrawn, and nothing is sent until the reader sends it.
 */
export function useDiscussElsewhere(task: TaskDto): DiscussElsewhere | undefined {
  const { api, drafts } = useSession();
  const opening = useRef(false);
  const place = discussPlace(task);
  if (place === undefined) return undefined;
  const { kind } = place.conversation;
  return {
    label: `Discuss in ${place.target}`,
    icon: kind === "private" ? "lock" : kind === "dm" ? "at" : "hash",
    open() {
      if (opening.current) return;
      opening.current = true;
      void (async () => {
        // The asking event's number, so the channel cites the request itself; the Task alone when it cannot be read now.
        const eventId = task.waiting_event_id;
        const seq = eventId === null
          ? undefined
          : await askingSeq(eventId, async (before) => (await api.messages(task.ref, { limit: ASKING_PAGE, ...(before === undefined ? {} : { before }) })).messages)
            .catch(() => undefined);
        drafts.write(place.draftKey, withDiscussion(drafts.get(place.draftKey).text, discussionDraft(task, seq)), place.target);
        navigateHash(hashForConversation(place.conversation));
      })().finally(() => {
        opening.current = false;
      });
    },
  };
}

/** Keep new messages below the reply controls and outside the composer’s keyboard scroll target. */
export function DecisionDiscuss({ task }: { readonly task: TaskDto }) {
  return (
    <>
      <AskInTask task={task} />
      <FollowUps task={task} />
    </>
  );
}

function AskInTask({ task }: { readonly task: TaskDto }) {
  const { api, me, refreshAfterMutation } = useSession();
  const queries = useQueryClient();
  const elsewhere = useDiscussElsewhere(task);
  const [asking, setAsking] = useState(false);
  const [sent, setSent] = useState(false);
  const block = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  const { visualHeightPx } = useKeyboardViewport();
  // Opened, the box takes the focus (a phone's message box never does by itself) with the caret after a draft begun on
  // the Task's page, and stays in sight with "Not yet" while it grows with what is written and when the software
  // keyboard takes its room: opened at the bottom of the screen, it would grow out of sight below.
  useLayoutEffect(() => {
    const element = block.current;
    if (!asking || element === null) {
      focused.current = false;
      return;
    }
    if (!focused.current) {
      focused.current = true;
      const box = element.querySelector("textarea");
      box?.focus({ preventScroll: true });
      box?.setSelectionRange(box.value.length, box.value.length);
    }
    const reveal = () => {
      if (element.contains(document.activeElement)) showItself(element);
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(element);
    return () => observer.disconnect();
  }, [asking, visualHeightPx]);
  return (
    <div ref={block} className="mt-2.5 border-t border-hairline pt-2">
      {asking ? (
        <>
          <Composer
            {...taskComposer(task, me.handle, task.ref)}
            inCard
            target={task.ref}
            onSend={async (content, idempotencyKey) => {
              const { message } = await api.send(task.ref, content, idempotencyKey);
              void addSent(api, queries, task.ref, message).catch(() => undefined);
              void refreshAfterMutation(queryPrefix("inbox"));
              setSent(true);
              setAsking(false);
            }}
          />
          <button type="button" className={QUIET_BUTTON} onClick={() => setAsking(false)}>
            Not yet
          </button>
        </>
      ) : (
        <>
          <p role={sent ? "status" : undefined} className="mb-1 text-xs text-ink-500 dark:text-ink-400">
            {sent ? (
              <>
                Asked in <RefStub text={task.ref} href={hashForTarget(task.ref)} />; the request stays open.
              </>
            ) : (
              "Not ready to reply? Either way the request stays open."
            )}
          </p>
          <div className="flex flex-wrap gap-1">
            <button type="button" className={QUIET_BUTTON} onClick={() => setAsking(true)}>
              <Icon name="thread" className="size-3.5" />
              Ask a follow-up…
            </button>
            {elsewhere && (
              <button type="button" className={QUIET_BUTTON} onClick={elsewhere.open}>
                <Icon name={elsewhere.icon} className="size-3.5" />
                {elsewhere.label}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** Subscribe to the same live, peek-only timeline as the Task. Only its conversation pane advances the read cursor. */
function FollowUps({ task }: { readonly task: TaskDto }) {
  const { api } = useSession();
  const queries = useQueryClient();
  const { ref, waiting_event_id: eventId } = task;
  const timeline = useQuery({
    queryKey: timelineKey(ref), queryFn: () => openTimeline(api, ref), staleTime: Infinity, gcTime: 0,
  });
  const messages = timeline.data?.messages ?? [];
  const anchor = messages.find((message) => message.id === eventId)?.conv_seq;
  // On returning after a long discussion, the request itself can precede the newest page.
  const earlier = useQuery({
    queryKey: ["discussionStart", ref, eventId],
    enabled: !!eventId && anchor === undefined && !!timeline.data?.hasEarlier,
    queryFn: () => askingSeq(eventId!, async (before) =>
      (await api.messages(ref, { limit: ASKING_PAGE, before: before ?? messages[0]!.conv_seq })).messages).then((seq) => seq ?? null),
    staleTime: Infinity, retry: false,
  });
  const seq = anchor ?? earlier.data ?? undefined;
  const previous = useMutation({ mutationFn: () => loadEarlier(api, queries, ref) });
  const discussion = discussionAfter(messages, seq);
  const log = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (log.current && atEnd.current) log.current.scrollTop = log.current.scrollHeight;
  }, [discussion.at(-1)?.id]);
  if (timeline.isPending || (seq === undefined && earlier.isFetching)) return null;
  if (timeline.isError || seq === undefined) {
    return <p className="mt-2 text-xs">Could not load follow-ups. <TaskLink taskRef={ref} className={LINK}>Open Task</TaskLink></p>;
  }
  const hasEarlier = (messages[0]?.conv_seq ?? 0) > seq + 1;
  if (!discussion.length && !hasEarlier) return null;
  return (
    <div ref={log} role="log" aria-label="Follow-ups" tabIndex={0}
      className="mt-2 max-h-64 min-w-0 divide-y divide-hairline overflow-y-auto text-sm"
      onScroll={({ currentTarget: el }) => { atEnd.current = el.scrollHeight - el.scrollTop <= el.clientHeight + 2; }}>
      {hasEarlier && (
        <button type="button" className={INLINE_QUIET_BUTTON} disabled={previous.isPending}
          onClick={() => previous.mutate()}>
          {previous.isError ? "Could not load earlier messages. Retry" : "Show earlier follow-ups"}
        </button>
      )}
      {discussion.map((message) => (
        <article key={message.id} className="py-1.5">
          <div className="mb-1 flex items-center gap-2 text-xs">
            <Who handle={message.sender_handle} className="font-semibold" />
            <MessageTime at={message.created_at} />
          </div>
          <div className="request-prose"><Markdown chat text={message.content} /></div>
        </article>
      ))}
    </div>
  );
}
