import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useState } from "react";

import type { MessageDto, MessageRequestDto } from "@pier/shared/protocol";

import { mayDecideRequest, requestStandingText } from "../messages/ownerRequests.ts";
import { ANSWER_BUTTON, Icon, OUTLINE_BUTTON, QUESTION_BOX } from "./bits.tsx";
import { reportFailure } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

/** How each request among the conversation's messages stands as the page holds it (messages/ownerRequests.ts). */
export const LiveRequestsContext = createContext<ReadonlyMap<string, MessageRequestDto> | undefined>(undefined);

/**
 * Approve or decline a request asked in a message (T-1027). Each names the request it was shown on: decided or asked
 * again since, the server refuses it, and nothing is decided on a request not seen.
 */
export function RequestButtons({ messageId, request, compact = false }: { readonly messageId: string; readonly request: MessageRequestDto; readonly compact?: boolean }) {
  const { api } = useSession();
  const queries = useQueryClient();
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
    void queries.invalidateQueries({ queryKey: ["inbox"] });
    setSending(undefined);
  };
  return (
    <>
      {request.options.map((option) => {
        const approves = option.decision === "approved";
        return (
          <button
            key={option.text}
            type="button"
            data-request-option={option.decision}
            aria-busy={sending === option.text}
            className={`${approves ? ANSWER_BUTTON : OUTLINE_BUTTON} max-w-full text-left`}
            disabled={sending !== undefined || decided === messageId}
            onClick={(event) => {
              event.stopPropagation();
              void decide(approves ? "approve" : "decline", option.text);
            }}
          >
            <Icon name={approves ? "check" : "close"} className={compact ? "size-3.5" : "size-4"} />
            <span className="min-w-0 break-words">{option.text}</span>
            <span aria-hidden="true" className="text-[0.7rem] font-normal uppercase tracking-wide opacity-70">
              {approves ? "Approve" : "Decline"}
            </span>
          </button>
        );
      })}
    </>
  );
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
      : "rounded-lg bg-ink-50/70 px-3 py-2 ring-1 ring-ink-200/80 ring-inset dark:bg-ink-900/50 dark:ring-ink-800";
  return (
    <div data-request={request.state} className={`mt-2 flex flex-wrap items-center gap-1.5 ${box}`}>
      <span className="mr-auto text-xs text-ink-700 dark:text-ink-200">{requestStandingText(request)}</span>
      {decides && <RequestButtons messageId={message.id} request={request} compact />}
    </div>
  );
}
