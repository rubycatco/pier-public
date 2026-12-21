import { currentPushedFrom, openFrom } from "../backTo.ts";
import { hashForDoc, hashForTarget, isPlainLeftClick } from "../routes.ts";
import { LINK, OUTLINE_BUTTON } from "./bits.tsx";

/** Return to the original Doc entry when possible. A specific comment gets its own bookmarkable destination. */
export function DiscussionDocLink({ docRef, comment }: { readonly docRef: string; readonly comment?: number }) {
  const href = hashForDoc(docRef) + (comment === undefined ? "" : `?comment=${comment}`);
  return (
    <a
      href={href}
      className={comment === undefined ? OUTLINE_BUTTON : LINK}
      onClick={(event) => {
        if (!isPlainLeftClick(event)) return;
        event.preventDefault();
        if (currentPushedFrom() === href) history.back();
        else openFrom(href, hashForTarget(docRef));
      }}
    >
      {comment === undefined ? "View Doc" : `View comment [${comment}]`}
    </a>
  );
}
