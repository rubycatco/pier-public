/**
 * What an agent asks the owner to approve in a message, without a Task (T-1027): the request is a message in a
 * thread of a channel, or in the agent's direct conversation with the owner, and the owner's decision is an event
 * under it. Whether it still waits is worked out when it is read, as for a Task's `waiting_event_id`: it waits until
 * a decision names it, or the same agent asks again in the same conversation. Only what the server then does is
 * asked this way, and of that only what `MESSAGE_REQUEST_KINDS` lists; the rest is asked from a Task.
 */

import type { MessageDto } from "./conversations.ts";
import type { TaskDecision, TaskWaitingActionKind, TaskWaitingActionRequest, TaskWaitingOption } from "./tasks.ts";

/** What may be asked in a message: the rest is asked from a Task (`--task T-n`). */
export const MESSAGE_REQUEST_KINDS = ["create_agent"] as const satisfies readonly TaskWaitingActionKind[];
export type MessageRequestKind = (typeof MESSAGE_REQUEST_KINDS)[number];

/** `open` until decided; `superseded` once its asker asked again in the same conversation before a decision. */
export const MESSAGE_REQUEST_STATES = ["open", "approved", "declined", "superseded"] as const;
export type MessageRequestState = (typeof MESSAGE_REQUEST_STATES)[number];

/** On a message that asks the owner: what it asks, the buttons, and how it stands now. */
export interface MessageRequestDto {
  readonly kind: TaskWaitingActionKind;
  readonly options: readonly TaskWaitingOption[];
  readonly state: MessageRequestState;
  /** Approved: whether the server did it (`false`: the decision says why not). */
  readonly done?: boolean | undefined;
  /** Decided: by whom, and the decision's `conv_seq` in the same conversation. */
  readonly decided_by?: string | undefined;
  readonly decision_seq?: number | undefined;
}

/** On the event that decides a request: which one, and what came of it. */
export interface RequestDecisionDto {
  readonly request_id: string;
  readonly decision: TaskDecision;
  /** Approved: whether the server did it. */
  readonly done?: boolean | undefined;
}

/** `POST /api/conversations/:target/requests`: an admin agent asks the owner, in a channel's thread or its DM with them. */
export interface AskOwnerBody {
  readonly action: Extract<TaskWaitingActionRequest, { readonly kind: MessageRequestKind }>;
  /** Why it is asked, said under the values the server fixes. */
  readonly reason?: string | undefined;
}

export interface AskOwnerResponse {
  readonly message: MessageDto;
  /** True when the same request still waited there: it is the one returned, and nothing new is sent. */
  readonly replayed: boolean;
}

/** `POST /api/messages/:id/approve` and `/decline`: the owner decides; `note` is a condition, or why not. */
export interface RequestDecisionBody {
  readonly note?: string | undefined;
}

export interface RequestDecisionResponse {
  /** The request, as it stands now. */
  readonly request: MessageDto;
  /** The decision, said under it. */
  readonly decision: MessageDto;
}

/** A request that waits for the caller (`GET /api/inbox`'s `requests`), with where it is. */
export interface InboxRequest {
  readonly message: MessageDto;
  /** Where it was asked, such as `#general:12` or `@ada`. */
  readonly target: string;
  /** True while it is unread where the inbox counts it already, so a badge does not count it twice. */
  readonly counted_unread: boolean;
  /** While the caller has put off its conversation (`later.ts`): until when. */
  readonly later_until?: string | undefined;
}
