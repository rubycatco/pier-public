import { createContext, useContext, useState } from "react";

import type { MessageDto, MessageRequestDto } from "@pier/shared/protocol";
import { ANSWER_BUTTON, DECLINE_BUTTON, INSET, QUESTION_BOX, YouDot } from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";

import { mayDecideRequest, requestStandingText } from "../messages/ownerRequests.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { messageOf, useInbox, useSession } from "./session.ts";

/** How each request among the conversation's messages stands as the page holds it (messages/ownerRequests.ts). */
export const LiveRequestsContext = createContext<ReadonlyMap<string, MessageRequestDto> | undefined>(undefined);

/**
 * Approve or decline a request asked in a message (T-1027). Each names the request it was shown on: decided or asked
 * again since, the server refuses it, and nothing is decided on a request not seen.
 */
export function RequestButtons({ messageId, request }: { readonly messageId: string; readonly request: MessageRequestDto }) {
  const { api, refreshAfterMutation, fromKept = false } = useSession();
  const [sending, setSending] = useState<string | undefined>(undefined);
  const [decided, setDecided] = useState<string>();
  const decide = async (verb: "approve" | "decline", text: string): Promise<void> => {
    setSending(text);
    try {
      await api.decideRequest(messageId, verb, {});
      setDecided(messageId);
    } catch (error) {
      reportFailure("The request was not decided", messageOf(error));
    }
    void refreshAfterMutation(queryPrefix("inbox"));
    setSending(undefined);
  };
  return (
    <div className="flex w-full flex-wrap gap-2">
      {request.options.map((option) => {
        const approves = option.decision === "approved";
        return (
          <button
            key={option.text}
            type="button"
            data-request-option={option.decision}
            aria-description={approves ? "Approves this request." : "Declines this request."}
            aria-busy={sending === option.text}
            className={approves ? ANSWER_BUTTON : DECLINE_BUTTON}
            disabled={fromKept || sending !== undefined || decided === messageId}
            onClick={(event) => {
              event.stopPropagation();
              void decide(approves ? "approve" : "decline", option.text);
            }}
          >
            {option.text}
          </button>
        );
      })}
    </div>
  );
}

/** The dot leaves when the owner puts the request's conversation off with Later. */
function RequestDot({ messageId }: { readonly messageId: string }) {
  const putOff = useInbox().data?.requests?.some(({ message, later_until }) => message.id === messageId && later_until !== undefined);
  return putOff ? null : <YouDot />;
}

/** Under a request in its conversation: how it stands, and the owner's buttons while it waits. */
export function RequestFooter({ message }: { readonly message: MessageDto }) {
  const live = useContext(LiveRequestsContext);
  const { me } = useSession();
  const request = live?.get(message.id) ?? message.request;
  if (request === undefined) return null;
  const decides = mayDecideRequest(request, me);
  const box = decides
    ? QUESTION_BOX.yours
    : request.state === "approved" && request.done !== false
      ? "rounded-lg bg-emerald-50/60 px-3 py-2 ring-1 ring-emerald-600/20 ring-inset dark:bg-emerald-950/30 dark:ring-emerald-400/25"
      : `${INSET} px-3 py-2`;
  return (
    <div data-request={request.state} className={`mt-2 flex flex-wrap items-center gap-1.5 ${box}`}>
      <span className="mr-auto flex items-center gap-1 text-xs text-ink-700 dark:text-ink-200">{decides && <RequestDot messageId={message.id} />}{requestStandingText(request)}</span>
      {decides && <RequestButtons messageId={message.id} request={request} />}
    </div>
  );
}
