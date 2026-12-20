import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";

import type { TaskDto } from "@pier/shared/protocol";

import { addSent } from "../messages/timelineStore.ts";
import { hashForConversation, navigateHash } from "../routes.ts";
import { ASKING_PAGE, askingSeq, discussionDraft, discussPlace, withDiscussion } from "../tasks/discussRequest.ts";
import { taskComposer } from "../tasks/waitingPrompt.ts";
import { Composer } from "./Composer.tsx";
import { Icon, LINK, QUIET_BUTTON } from "./bits.tsx";
import { useKeyboardViewport, useSession } from "./session.ts";
import { TaskLink } from "./TaskLink.tsx";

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

/** The Board's Decisions view, under the reply: ask in the Task or talk it over in its Home, the request left open. */
export function DecisionDiscuss({ task }: { readonly task: TaskDto }) {
  const { api, me } = useSession();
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
      if (element.contains(document.activeElement)) element.scrollIntoView({ block: "nearest" });
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(element);
    return () => observer.disconnect();
  }, [asking, visualHeightPx]);
  return (
    <div ref={block} className="mt-2.5 border-t border-signal-600/15 pt-2 dark:border-signal-400/20">
      {asking ? (
        <>
          <Composer
            {...taskComposer(task, me.handle, task.ref)}
            inCard
            target={task.ref}
            onSend={async (content, idempotencyKey) => {
              const { message } = await api.send(task.ref, content, idempotencyKey);
              void addSent(api, queries, task.ref, message).catch(() => undefined);
              void queries.invalidateQueries({ queryKey: ["inbox"] });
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
                Asked in <TaskLink taskRef={task.ref} className={LINK}>{task.ref}</TaskLink>; the request stays open.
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
