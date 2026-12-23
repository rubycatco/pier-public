import { useState, type KeyboardEvent, type MouseEvent } from "react";

import { createRequestClickGuard } from "../tasks/approval.ts";

/**
 * Capture before any reply button, including a preset or the next card's button under the pointer. `key` says what the
 * buttons answer now: a second tap meant for the one before does nothing.
 */
export function useRequestGuard(key: string) {
  const [allow] = useState(createRequestClickGuard);
  return {
    onClickCapture(event: MouseEvent) {
      // A fast tap on Continue reply or a navigation button cannot send anything.
      const sends = event.target instanceof Element &&
        !!event.target.closest("[data-send-decision], [data-waiting-option], [data-question-option], [data-question-send], [data-request-option]");
      if (!allow(key, event, sends)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onKeyDownCapture(event: KeyboardEvent) {
      if (event.repeat && event.key === "Enter" && event.target instanceof HTMLButtonElement) event.preventDefault();
    },
  };
}
