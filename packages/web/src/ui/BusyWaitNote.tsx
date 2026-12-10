import { DOC_REF_PATTERN } from "@pier/shared/protocol";

import { hashForDoc, hashForTarget } from "../routes.ts";
import { LINK } from "./bits.tsx";
import { PlaceLink } from "./TaskLink.tsx";

/**
 * Shared explanation when an agent's one non-Task Run is working in another conversation,
 * matching `formatWakeWait` (`its Run is at work in <target> and comes here when that turn ends`)
 * while linking `target` when visible to the caller.
 */
export function BusyWaitNote({
  target,
  linkClassName = LINK,
}: {
  readonly target: string | null;
  readonly linkClassName?: string | undefined;
}) {
  return (
    <>
      its Run is at work{" "}
      {target === null ? (
        "elsewhere"
      ) : (
        <>
          in{" "}
          <PlaceLink
            href={DOC_REF_PATTERN.test(target) ? hashForDoc(target) : hashForTarget(target)}
            className={`rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-signal-500 ${linkClassName}`}
          >
            {target}
          </PlaceLink>
        </>
      )}{" "}
      and comes here when that turn ends
    </>
  );
}
