/**
 * Where "Mentioned in N places" goes on a Task's or a Doc's page (T-627). Kept apart from `References.tsx`, which is
 * shared by the first screen and must not import the routes back.
 */

import { hashForDocLinks, hashForTaskView, navigateHash, switchViewInPlace } from "../routes.ts";
import { askForMentions } from "../tasks/mentionsFocus.ts";

/** Opens the Map of a Task (`T-42`) or a Doc (`D-12`) at the places that mention it. */
export function openMentionsInLinks(ref: string): void {
  askForMentions(ref);
  if (ref.startsWith("D-")) switchViewInPlace(hashForDocLinks(ref));
  else navigateHash(hashForTaskView(ref, "links"), "push");
}
