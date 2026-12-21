/** The error codes of the HTTP API and the body an error answers with. */

export const API_ERROR_CODES = [
  "UNAUTHENTICATED",
  "TOO_MANY_ATTEMPTS",
  "SECOND_FACTOR_REQUIRED",
  "FORBIDDEN",
  "INVALID_REQUEST",
  "NOT_FOUND",
  "CONVERSATION_NOT_FOUND",
  "CONVERSATION_ARCHIVED",
  "UNSEEN_MESSAGES",
  "TASK_NOT_FOUND",
  "PAIRING_NOT_FOUND",
  "TASK_CONFLICT",
  "TASK_BLOCKED",
  "PR_NOT_MERGED",
  "PR_CHECK_FAILED",
  "DEPENDENCY_CYCLE",
  "DOC_NOT_FOUND",
  "DOC_EDIT_REFUSED",
  "DOC_CONFLICT",
  "OVERWRITES_OTHERS",
  "DOC_SETTLED",
  "UNREAD_COMMENTS",
  "DOC_COMMENT_NOT_FOUND",
  "ATTACHMENT_NOT_FOUND",
  "AGENT_NOT_FOUND",
  "RUN_NOT_FOUND",
  "RUNNER_UNAVAILABLE",
  "RUNNER_PAUSED",
  "SIDE_QUESTION_UNAVAILABLE",
  "SIDE_QUESTION_NOT_FOUND",
  "LIMIT_RESET_REFUSED",
  "BACKGROUND_NOT_FOUND",
  "ATTACHMENT_TOO_LARGE",
  "WAKE_NOT_FOUND",
  "WAKE_REFUSED",
  // Older servers returned this for the retired standby route. Diagnostics still recognize their responses.
  "STANDBY_REFUSED",
  "WORKSPACE_UNAVAILABLE",
  "LEASE_FENCED",
  "NOT_READY",
  "SERVER_UNREACHABLE",
  "INTERNAL",
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiErrorResponse {
  readonly error: { readonly code: ApiErrorCode; readonly message: string };
}
