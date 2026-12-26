/** The frame of what is open under a line of a Doc: the reference it is about first, its close button last. */

import type { HTMLAttributes, ReactNode } from "react";

import { Icon, ICON_BUTTON_SM, QUESTION_BOX } from "@pier/design/bits";

import { RefStub } from "./RefStub.tsx";

export function UnderFrame({ about, href, asks = false, title, actions, onClose, children, ...rest }: Omit<HTMLAttributes<HTMLElement>, "title" | "className"> & {
  readonly about: string;
  readonly href: string;
  /** It holds a question to the reader. */
  readonly asks?: boolean | undefined;
  readonly title: ReactNode;
  readonly actions?: ReactNode;
  onClose(): void;
}) {
  return (
    <section aria-label={`${about} under this line`} {...rest} className={`${asks ? QUESTION_BOX.frame : "border border-hairline bg-paper"} font-sans text-sm leading-normal text-ink-700 dark:bg-ink-900 dark:text-ink-200`}>
      <header className="flex min-h-9 flex-wrap items-center gap-x-2 border-b border-hairline py-0.5 pr-1 pl-3">
        <RefStub text={about} href={href} />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {actions}
        <button type="button" aria-label={`Close ${about}`} title="Close" className={ICON_BUTTON_SM} onClick={onClose}>
          <Icon name="close" className="size-3.5" />
        </button>
      </header>
      {children}
    </section>
  );
}
