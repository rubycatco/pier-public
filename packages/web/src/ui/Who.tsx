/**
 * Someone named in UI chrome or metadata: a small avatar where the `@` was, then the bare handle (T-928).
 * The `@` stays in the text at zero size, so copying, find-in-page and accessible names still read `@handle`
 * (an `sr-only` one would be read apart, as `@ handle`).
 * Where people type or copy a handle (composer, autocomplete, code, Copy buttons), keep the literal `@handle`.
 */

import { Fragment, useMemo } from "react";

import { type AvatarSize } from "@pier/design/bits";

import { splitHandles } from "../messages/handleParts.ts";
import { Avatar } from "./Avatar.tsx";
import { useActors } from "./session.ts";

/** The avatar alone, sized to sit in a line of text; round for people, square for agents. */
export function WhoFace({ handle, size = "icon-sm", className = "" }: {
  readonly handle: string;
  readonly size?: AvatarSize | undefined;
  readonly className?: string | undefined;
}) {
  const actors = useActors().data?.actors;
  const actor = actors?.find((each) => each.handle === handle) ?? actors?.find((each) => each.former_handles?.includes(handle));
  return (
    <span aria-hidden="true" className={`inline-block align-[-0.2em] ${className}`}>
      <Avatar handle={handle} agent={actor?.kind === "agent"} size={size} seed={actor?.avatar_seed} />
    </span>
  );
}

/** Avatar and handle, kept on one line. `className` styles the name, as the `@handle` it replaces was styled. */
export function Who({ handle, size = "icon-sm", className = "" }: {
  readonly handle: string;
  readonly size?: AvatarSize | undefined;
  readonly className?: string | undefined;
}) {
  return (
    <span data-who={handle} className={`whitespace-nowrap ${className}`}>
      <WhoFace handle={handle} size={size} className="mr-[0.25em]" />
      <span className="text-[0px] leading-none">@</span>
      {handle}
    </span>
  );
}

/**
 * Plain text, such as an event line or a waiting heading, with each `@handle` of someone here drawn as `Who`.
 * One span, so a flex parent such as `CHIP` keeps the spaces around the names.
 */
export function WhoText({ text, className = "" }: { readonly text: string; readonly className?: string | undefined }) {
  const actors = useActors().data?.actors;
  const parts = useMemo(() => {
    const known = new Set(actors?.map((actor) => actor.handle));
    return splitHandles(text, (handle) => known.has(handle));
  }, [text, actors]);
  return (
    <span className={className}>
      {parts.map((part, index) => (
        <Fragment key={index}>{part.kind === "text" ? part.text : <Who handle={part.handle} />}</Fragment>
      ))}
    </span>
  );
}
