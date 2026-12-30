import { useEffect, useState } from "react";

import { OUTLINE_BUTTON } from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";

import { messageOf } from "./session.ts";

/** Copies `text`, such as a one-time code or a command to run, and says for a moment that it did. */
export function CopyButton({ text, label }: { readonly text: string; readonly label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = (): void => {
    if (navigator.clipboard?.writeText === undefined) {
      reportFailure("Nothing was copied", "Clipboard access is not available in this browser.");
      return;
    }
    void navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      (failure: unknown) => reportFailure("Nothing was copied", messageOf(failure)),
    );
  };
  return (
    <button type="button" className={OUTLINE_BUTTON} onClick={copy}>
      {copied ? "Copied" : label}
    </button>
  );
}
