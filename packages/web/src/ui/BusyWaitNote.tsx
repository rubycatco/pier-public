import type { ReactNode } from "react";

import { DOC_REF_PATTERN } from "@pier/shared/protocol";
import { LINK } from "@pier/design/bits";

import { hashForDoc, hashForTarget } from "../routes.ts";
import { RefStub } from "./RefStub.tsx";
import { PlaceLink } from "./TaskLink.tsx";

const busyHref = (target: string) => (DOC_REF_PATTERN.test(target) ? hashForDoc(target) : hashForTarget(target));

/** A link to the conversation an agent is at work in, a Doc's or any other. */
export function BusyPlace({
  target,
  className = LINK,
  title,
  onFollow,
  children = target,
}: {
  readonly target: string;
  readonly className?: string | undefined;
  readonly title?: string | undefined;
  /** Runs as the link is followed, such as to close the dialog it is in. */
  readonly onFollow?: (() => void) | undefined;
  readonly children?: ReactNode;
}) {
  return (
    <PlaceLink
      href={busyHref(target)}
      className={`rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${className}`}
      title={title}
      onClick={onFollow}
    >
      {children}
    </PlaceLink>
  );
}

/**
 * Shared explanation when an agent's one non-Task Run is working in another conversation,
 * matching `formatWakeWait` (`its Run is at work in <target> and comes here when that turn ends`)
 * while linking `target` when visible to the caller.
 */
export function BusyWaitNote({
  target,
  className,
  onFollow,
}: {
  readonly target: string | null;
  readonly className?: string | undefined;
  readonly onFollow?: (() => void) | undefined;
}) {
  return (
    <>
      its Run is at work{" "}
      {target === null ? (
        "elsewhere"
      ) : (
        <>
          in <RefStub text={target} live href={busyHref(target)} className={className} onFollow={onFollow} />
        </>
      )}{" "}
      and comes here when that turn ends
    </>
  );
}
