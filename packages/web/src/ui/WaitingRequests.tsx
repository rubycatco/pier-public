import type { InboxRequest } from "@pier/shared/protocol";
import { AskedOfYou, GROUP_LABEL, QUESTION_BOX } from "@pier/design/bits";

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
      <h2 className={`mb-1.5 ${GROUP_LABEL}`}>Decisions in messages</h2>
      <div data-waiting-request={message.id} className={QUESTION_BOX.yours}>
        <p className="flex flex-wrap items-baseline gap-x-2 text-xs">
          <span className="font-semibold text-you">@{message.sender_handle} requests approval</span>
          <a href={hashForTarget(target)} className="text-ink-600 underline underline-offset-2 dark:text-ink-300">
            in {target}
          </a>
        </p>
        <div className="min-w-0">
          <p className={`mt-2 ${QUESTION_BOX.title}`}><AskedOfYou text={requestHeadline(message)} /></p>
          {lines.length > 0 && (
            <ul className="mt-1 text-xs whitespace-pre-wrap text-ink-700 dark:text-ink-200">
              {lines.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="mt-3">
          <RequestButtons messageId={message.id} request={request} />
        </div>
      </div>
    </section>
  );
}
