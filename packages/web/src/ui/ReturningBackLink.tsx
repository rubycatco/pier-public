import type { ComponentProps } from "react";

import { BackLink } from "@pier/design/bits";

import { backLabelFor, currentPushedFrom, goBackFromPage } from "../backTo.ts";
import { CHANNELS_HASH, isPlainLeftClick } from "../routes.ts";

/** Where a page without a list of its own goes back to. */
export const TO_CHANNELS = { href: CHANNELS_HASH, label: "Back to all conversations" };

/** A `BackLink` that goes back to the list this page was opened from on a phone (`backTo.ts`), else to its usual parent. */
export function ReturningBackLink(props: Partial<Omit<ComponentProps<typeof BackLink>, "className" | "onClick">>) {
  const from = currentPushedFrom();
  if (from === undefined) return <BackLink {...TO_CHANNELS} {...props} />;
  return (
    <BackLink {...props} href={from} label={backLabelFor(from)} onClick={(event) => {
      if (!isPlainLeftClick(event)) return;
      event.preventDefault();
      goBackFromPage();
    }} />
  );
}
