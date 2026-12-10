import { UUID_PATTERN } from "@pier/shared/protocol";

/** Whether the text can be compared with a `uuid` column without Postgres rejecting the query. */
export function isUuid(text: string): boolean {
  return UUID_PATTERN.test(text);
}
