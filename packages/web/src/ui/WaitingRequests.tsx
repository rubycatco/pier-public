import type { InboxRequest } from "@pier/shared/protocol";

import { requestHeadline, requestValueLines } from "../messages/ownerRequests.ts";
import { hashForTarget } from "../routes.ts";
import { RequestButtons } from "./RequestCard.tsx";

/** A message approval in the Board's decision queue. */
export function WaitingRequest({ entry }: { readonly entry: InboxRequest }) {
  const { message, target } = entry;
  const request = message.request;
  if (request === undefined) return null;
  const lines = requestValueLines(message);
  return (
    <section aria-label="Decisions in messages" data-waiting-requests className="min-w-0">
      <h2 className="mb-1.5 text-xs font-semibold tracking-wide text-ink-600 uppercase dark:text-ink-300">Decisions in messages</h2>
      <div data-waiting-request={message.id} className="rounded-lg bg-white p-3 ring-1 ring-signal-600/20 ring-inset dark:bg-ink-900 dark:ring-signal-400/25">
        <p className="flex flex-wrap items-baseline gap-x-2 text-xs">
          <span className="font-semibold text-signal-800 dark:text-signal-200">@{message.sender_handle} requests approval</span>
          <a href={hashForTarget(target)} className="text-ink-600 underline underline-offset-2 dark:text-ink-300">
            in {target}
          </a>
        </p>
        <div className="min-w-0">
          <p className="mt-1 text-sm font-medium text-ink-900 dark:text-ink-50">{requestHeadline(message)}</p>
          {lines.length > 0 && (
            <ul className="mt-1 text-xs whitespace-pre-wrap text-ink-700 dark:text-ink-200">
              {lines.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <RequestButtons messageId={message.id} request={request} compact />
        </div>
      </div>
    </section>
  );
}
