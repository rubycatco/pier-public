import type { InboxRequest } from "@pier/shared/protocol";

import { requestHeadline, requestValueLines } from "../messages/ownerRequests.ts";
import { hashForTarget } from "../routes.ts";
import { RequestButtons } from "./RequestCard.tsx";

/** The Board's and Today's requests asked in messages that wait on the owner: each with its values and buttons. */
export function WaitingRequests({ requests, className = "shrink-0 px-3 pt-2.5 sm:px-4" }: { readonly requests: readonly InboxRequest[]; readonly className?: string | undefined }) {
  if (requests.length === 0) return null;
  return (
    <section aria-label="Requests in messages waiting on you" data-waiting-requests className={className}>
      <h2 className="mb-1.5 text-xs font-semibold tracking-wide text-ink-600 uppercase dark:text-ink-300">Waiting on you · in messages</h2>
      <ul className="flex flex-col gap-2">
        {requests.map((each) => (
          <WaitingRequest key={each.message.id} each={each} />
        ))}
      </ul>
    </section>
  );
}

function WaitingRequest({ each }: { readonly each: InboxRequest }) {
  const { message, target } = each;
  const request = message.request;
  if (request === undefined) return null;
  const lines = requestValueLines(message);
  return (
    <li data-waiting-request={message.id} className="rounded-lg bg-white p-3 ring-1 ring-signal-600/20 ring-inset dark:bg-ink-900 dark:ring-signal-400/25">
      <p className="flex flex-wrap items-baseline gap-x-2 text-xs">
        <span className="font-semibold text-signal-800 dark:text-signal-200">@{message.sender_handle} requests approval</span>
        <a href={hashForTarget(target)} className="text-ink-600 underline underline-offset-2 dark:text-ink-300">
          in {target}
        </a>
      </p>
      <p className="mt-1 text-sm font-medium text-ink-900 dark:text-ink-50">{requestHeadline(message)}</p>
      {lines.length > 0 && (
        <ul className="mt-1 text-xs whitespace-pre-wrap text-ink-700 dark:text-ink-200">
          {lines.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <RequestButtons messageId={message.id} request={request} compact />
      </div>
    </li>
  );
}
