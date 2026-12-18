import type { ClientErrorStatusCode, ServerErrorStatusCode } from "hono/utils/http-status";

import type {
  ApiErrorCode,
  PrNotMergedResponse,
  TaskBlockedResponse,
  UnseenMessagesResponse,
  DocConflictDetails,
  DocEditRefusedDetails,
  DocSettledDetails,
  MessageDto,
  OverwritesOthersDetails,
  PublicationDraftChangedDetails,
  PublicationPreflightRefusalDetails,
  TaskLinkDto,
  TaskPullRequestDto,
  UnreadDocCommentsDetails,
} from "@pier/shared/protocol";

/** A failure the server can return to the caller with its public code and any recovery details. */
export abstract class ApiError extends Error {
  abstract readonly code: ApiErrorCode;
  abstract readonly status: ClientErrorStatusCode | ServerErrorStatusCode;
  declare readonly details?: object;
}

/** The request itself is wrong: a malformed target, body, query or header. */
export class InvalidRequestError extends ApiError {
  override readonly name = "InvalidRequestError";
  readonly code = "INVALID_REQUEST";
  readonly status = 400;
}

/** The caller is known, and this is not something it may do. */
export class ForbiddenError extends ApiError {
  override readonly name = "ForbiddenError";
  readonly code = "FORBIDDEN";
  readonly status = 403;
}

/**
 * The conversation does not exist, or the caller may not see it. The two cases
 * are deliberately one error, so a caller cannot probe for private conversations.
 */
export class ConversationNotFoundError extends ApiError {
  override readonly name = "ConversationNotFoundError";
  readonly code = "CONVERSATION_NOT_FOUND";
  readonly status = 404;

  /** `message` replaces the usual text only where the actor may already know more than "not found". */
  constructor(target: string, message = `Conversation ${target} was not found`) {
    super(message);
  }
}

export class ConversationArchivedError extends ApiError {
  override readonly name = "ConversationArchivedError";
  readonly code = "CONVERSATION_ARCHIVED";
  readonly status = 409;

  constructor(target: string) {
    super(`Conversation ${target} is archived and accepts no new messages`);
  }
}

/** The Task does not exist, or the caller may not see it: one error for both, as for conversations. */
/** No computer is waiting to be added with that code, or the pairing expired or was used. */
export class PairingNotFoundError extends ApiError {
  override readonly name = "PairingNotFoundError";
  readonly code = "PAIRING_NOT_FOUND";
  readonly status = 404;
}

export class TaskNotFoundError extends ApiError {
  override readonly name = "TaskNotFoundError";
  readonly code = "TASK_NOT_FOUND";
  readonly status = 404;

  constructor(reference: string) {
    super(`Task ${reference} was not found`);
  }
}

/** The Task is not in a state that allows what was asked. */
export class TaskConflictError extends ApiError {
  override readonly name = "TaskConflictError";
  readonly code = "TASK_CONFLICT";
  readonly status = 409;
}

/** The Task cannot be started: Tasks it depends on are not done. */
export class TaskBlockedError extends ApiError {
  override readonly name = "TaskBlockedError";
  readonly code = "TASK_BLOCKED";
  readonly status = 409;
  override readonly details: Omit<TaskBlockedResponse, "error">;

  constructor(reference: string, blockedBy: readonly TaskLinkDto[]) {
    super(`${reference} cannot be started before ${blockedBy.map((task) => `${task.ref} (${task.status})`).join(", ")}.`);
    this.details = { blocked_by: blockedBy };
  }
}

/** The Task is not done yet: pull requests of its own are open (T-39). */
export class PrNotMergedError extends ApiError {
  override readonly name = "PrNotMergedError";
  readonly code = "PR_NOT_MERGED";
  readonly status = 409;
  override readonly details: Omit<PrNotMergedResponse, "error">;

  constructor(message: string, openPrs: readonly TaskPullRequestDto[]) {
    super(message);
    this.details = { open_prs: openPrs };
  }
}

/** The Task's pull requests could not be read, so it is not done yet (T-39). */
export class PrCheckFailedError extends ApiError {
  override readonly name = "PrCheckFailedError";
  readonly code = "PR_CHECK_FAILED";
  readonly status = 409;
}

/** The dependency would make a Task wait for itself. */
export class DependencyCycleError extends ApiError {
  override readonly name = "DependencyCycleError";
  readonly code = "DEPENDENCY_CYCLE";
  readonly status = 409;

  constructor(reference: string, dependsOn: string) {
    super(
      `${reference} cannot depend on ${dependsOn}: ${dependsOn} already depends on ${reference}, directly or through other Tasks.`,
    );
  }
}

/** No wake has that number, or the caller may not see the conversation it is set in. */
export class WakeNotFoundError extends ApiError {
  override readonly name = "WakeNotFoundError";
  readonly code = "WAKE_NOT_FOUND";
  readonly status = 404;

  constructor(number: number | string) {
    super(`Wake ${number} was not found`);
  }
}

/** A wake cannot be set, or cannot be called off any more. The message says why. */
export class WakeRefusedError extends ApiError {
  override readonly name = "WakeRefusedError";
  readonly code = "WAKE_REFUSED";
  readonly status = 409;
}

/** The Run a request was made for has ended or been replaced. Its process must stop. */
export class RunFencedError extends ApiError {
  override readonly name = "RunFencedError";
  readonly code = "LEASE_FENCED";
  readonly status = 409;

  constructor(runId: string) {
    super(`Run ${runId} is no longer live. Stop working: nothing further from this Run will be accepted.`);
  }
}

/** The Freshness Gate refused a send: the sender has not seen these messages. */
export class UnseenMessagesError extends ApiError {
  override readonly name = "UnseenMessagesError";
  readonly code = "UNSEEN_MESSAGES";
  readonly status = 409;
  override readonly details: Omit<UnseenMessagesResponse, "error">;

  constructor(unseen: readonly MessageDto[], truncated: boolean, seenUpToSeq: number) {
    super("There are messages in this conversation that you have not seen. Read them, then send again.");
    this.details = { unseen, unseen_truncated: truncated, seen_up_to_seq: seenUpToSeq };
  }
}

/** The Doc does not exist, or the caller may not see it: one error for both, as for conversations. */
export class DocNotFoundError extends ApiError {
  override readonly name = "DocNotFoundError";
  readonly code = "DOC_NOT_FOUND";
  readonly status = 404;

  constructor(reference: string) {
    super(`Doc ${reference} was not found`);
  }
}

/** No edit of a Quote-Replace request could be applied. Carries the Doc as it is, to quote from. */
export class DocEditRefusedError extends ApiError {
  override readonly name = "DocEditRefusedError";
  readonly code = "DOC_EDIT_REFUSED";
  readonly status = 409;
  override readonly details: DocEditRefusedDetails;

  constructor(reference: string, details: DocEditRefusedDetails) {
    super(
      `No edit was applied to ${reference}: each old_text must occur exactly once in version ${details.version} and differ from its new_text. Quote from the content below and try again.`,
    );
    this.details = details;
  }
}

/** A whole-Doc submission and a change made since its base changed the same blocks differently. */
export class DocConflictError extends ApiError {
  override readonly name = "DocConflictError";
  readonly code = "DOC_CONFLICT";
  readonly status = 409;
  override readonly details: DocConflictDetails;

  constructor(reference: string, details: DocConflictDetails) {
    super(
      `Nothing was written to ${reference}: since your base version it was changed where you changed it too. Take its version ${details.version}, make your change to that, and submit again.`,
    );
    this.details = details;
  }
}

/** An agent's whole-Doc submission would change blocks others wrote last. */
export class OverwritesOthersError extends ApiError {
  override readonly name = "OverwritesOthersError";
  readonly code = "OVERWRITES_OTHERS";
  readonly status = 409;
  override readonly details: OverwritesOthersDetails;

  constructor(reference: string, details: OverwritesOthersDetails) {
    super(
      `Nothing was written to ${reference}: your text changes or removes what others wrote last. Sending it again changes nothing. Change those places by quoting them (pier doc edit --old ... --new ...), or submit with keep_others to leave them as they are.`,
    );
    this.details = details;
  }
}

/** The Doc was settled; a change must say it reopens it. */
export class DocSettledError extends ApiError {
  override readonly name = "DocSettledError";
  readonly code = "DOC_SETTLED";
  readonly status = 409;
  override readonly details: DocSettledDetails;

  constructor(reference: string, details: DocSettledDetails) {
    super(
      `${reference} was settled at version ${details.settled_version}, so nothing was written. If it should change all the same, send the change again with reopen; ${reference} then is working again.`,
    );
    this.details = details;
  }
}

/** The comment does not exist on this Doc, or is someone else's draft. */
export class DocCommentNotFoundError extends ApiError {
  override readonly name = "DocCommentNotFoundError";
  readonly code = "DOC_COMMENT_NOT_FOUND";
  readonly status = 404;

  constructor(reference: string, number: number) {
    super(`${reference} has no comment ${number}`);
  }
}

/** An agent's change would touch text with comments it has not seen. */
export class UnreadDocCommentsError extends ApiError {
  override readonly name = "UnreadDocCommentsError";
  readonly code = "UNREAD_COMMENTS";
  readonly status = 409;
  override readonly details: UnreadDocCommentsDetails;

  constructor(reference: string, details: UnreadDocCommentsDetails) {
    super(
      `Nothing was written to ${reference}: there are comments on the text you are changing that you have not seen. Read them (pier doc show ${reference}), then make the change again.`,
    );
    this.details = details;
  }
}

/** The public preview draft changed since it was reviewed; review the current draft before approving. */
export class PublicationDraftChangedError extends ApiError {
  override readonly name = "PublicationDraftChangedError";
  readonly code = "PUBLICATION_DRAFT_CHANGED";
  readonly status = 409;
  override readonly details: PublicationDraftChangedDetails;

  constructor(reference: string, details: PublicationDraftChangedDetails) {
    super(
      `Nothing was published for ${reference}: the public preview draft changed while you were reviewing it. Review the latest draft and confirm again.`,
    );
    this.details = details;
  }
}

/** Server preflight found hard-blocking items (credentials, attachments, unsafe URLs, or private excerpts). */
export class PublicationBlockedError extends ApiError {
  override readonly name = "PublicationBlockedError";
  readonly code = "PUBLICATION_BLOCKED";
  readonly status = 409;
  override readonly details: PublicationPreflightRefusalDetails;

  constructor(reference: string, details: PublicationPreflightRefusalDetails) {
    super(
      `Cannot publish ${reference}: remove all blocking preflight items (credentials, attachment links, unsafe URLs, or private conversation excerpts) first.`,
    );
    this.details = details;
  }
}

/** Server preflight found warnings that the owner has not explicitly acknowledged. */
export class PublicationWarningsUnconfirmedError extends ApiError {
  override readonly name = "PublicationWarningsUnconfirmedError";
  readonly code = "PUBLICATION_WARNINGS_UNCONFIRMED";
  readonly status = 409;
  override readonly details: PublicationPreflightRefusalDetails;

  constructor(reference: string, details: PublicationPreflightRefusalDetails) {
    super(
      `Cannot publish ${reference} yet: review the preflight warnings and explicitly confirm they are safe to publish.`,
    );
    this.details = details;
  }
}

/** No attachment has that id, or the actor cannot see the conversation it belongs to. */
export class AttachmentNotFoundError extends ApiError {
  override readonly name = "AttachmentNotFoundError";
  readonly code = "ATTACHMENT_NOT_FOUND";
  readonly status = 404;

  constructor(reference: string) {
    super(`No attachment ${reference}`);
  }
}

/** The upload is larger than an attachment may be. */
export class AttachmentTooLargeError extends ApiError {
  override readonly name = "AttachmentTooLargeError";
  readonly code = "ATTACHMENT_TOO_LARGE";
  readonly status = 413;

  constructor(limit: number) {
    super(`An attachment is at most ${limit / 1024 / 1024} MB.`);
  }
}

/** No agent has that handle. A person's handle names no agent. */
export class AgentNotFoundError extends ApiError {
  override readonly name = "AgentNotFoundError";
  readonly code = "AGENT_NOT_FOUND";
  readonly status = 404;

  constructor(handle: string) {
    super(`No agent is called ${handle}.`);
  }
}

/** An agent's memory has no such commit or file, or none that its branch `main` holds. */
export class MemoryNotFoundError extends ApiError {
  override readonly name = "MemoryNotFoundError";
  readonly code = "NOT_FOUND";
  readonly status = 404;
}

/** No request in a message has that id that the caller sees (messages/ownerRequests.ts). */
export class RequestNotFoundError extends ApiError {
  override readonly name = "RequestNotFoundError";
  readonly code = "NOT_FOUND";
  readonly status = 404;

  constructor(id: string) {
    super(`No request ${id} that you see. A Task's request is decided on its Task.`);
  }
}

/** No live Run has that id. */
export class RunNotFoundError extends ApiError {
  override readonly name = "RunNotFoundError";
  readonly code = "RUN_NOT_FOUND";
  readonly status = 404;

  constructor(runId: string, message = `No Run ${runId} is running.`) {
    super(message);
  }
}

/** The machine a Run is on cannot be asked right now: its daemon is not connected, or did not answer in time. */
export class RunnerUnavailableError extends ApiError {
  override readonly name = "RunnerUnavailableError";
  readonly code = "RUNNER_UNAVAILABLE";
  readonly status = 503;
}

/** No computer with that id. */
export class RunnerNotFoundError extends ApiError {
  override readonly name = "RunnerNotFoundError";
  readonly code = "NOT_FOUND";
  readonly status = 404;

  constructor(runnerId: string) {
    super(`No computer ${runnerId}.`);
  }
}

/** A limit reset is not spent now; the message says why. Nothing was spent. */
export class LimitResetRefusedError extends ApiError {
  override readonly name = "LimitResetRefusedError";
  readonly code = "LIMIT_RESET_REFUSED";
  readonly status = 409;
}

/** The caller cannot ask this Run's agent a side question now; the message says why. */
export class SideQuestionUnavailableError extends ApiError {
  override readonly name = "SideQuestionUnavailableError";
  readonly code = "SIDE_QUESTION_UNAVAILABLE";
  readonly status = 409;
}

/** No side question with that id was asked by the caller. Someone else's is the same error, so ids cannot be probed. */
export class SideQuestionNotFoundError extends ApiError {
  override readonly name = "SideQuestionNotFoundError";
  readonly code = "SIDE_QUESTION_NOT_FOUND";
  readonly status = 404;

  constructor(id: string) {
    super(`You asked no side question ${id}.`);
  }
}

/** No background process with that id runs on a machine the actor may manage. */
export class BackgroundNotFoundError extends ApiError {
  override readonly name = "BackgroundNotFoundError";
  readonly code = "BACKGROUND_NOT_FOUND";
  readonly status = 404;

  constructor(id: string) {
    super(`No background process ${id} is running on a machine you manage, or its daemon is not connected.`);
  }
}
