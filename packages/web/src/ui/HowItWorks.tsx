import type { ReactNode } from "react";

import { QUIET_BUTTON } from "@pier/design/bits";

/** Holds for either way of changing a runtime's account. */
export const KEEPS_NOTHING = "Pier stores no password or token and never switches by itself. Sessions at work finish their turn first, then go on with the new account.";

/** What changing the account on a usage card depends on and does, folded away until asked for (T-709). */
export function HowItWorks({ children }: { readonly children: ReactNode }) {
  return <div className="mt-1.5 space-y-1.5 text-xs leading-5 text-ink-600 dark:text-ink-400">{children}</div>;
}

export function HowItWorksToggle({ shown, onToggle }: { readonly shown: boolean; onToggle(): void }) {
  return (
    <button type="button" className={`${QUIET_BUTTON} -ml-1.5 text-xs`} aria-expanded={shown} onClick={onToggle}>
      How this works
    </button>
  );
}
