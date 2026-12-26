import type { FormEvent, ReactNode } from "react";

import { SHEET, SHEET_TITLE } from "@pier/design/bits";
import { Wordmark } from "@pier/design/brand";

import "../pixel/signIn.css";

/** Sign-in and email links share the same form over the harbor. */
export function AuthCard({ title, children, onSubmit }: { readonly title: string; readonly children: ReactNode; onSubmit?(event: FormEvent): void }) {
  return (
    <div className="auth-page isolate grid h-full grid-rows-[auto_1fr] justify-items-center overflow-y-auto pt-[max(1rem,var(--safe-top))] lg:grid-cols-[9%_1fr] lg:grid-rows-1 lg:justify-items-start lg:pb-[max(1rem,var(--safe-bottom))]">
      <div className="mt-8 flex w-full max-w-sm flex-col items-center max-lg:w-[calc(100%-2rem)] lg:col-start-2 lg:my-auto">
        <p className="mb-6">
          <Wordmark large />
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit?.(event);
          }}
          className={`${SHEET} w-full p-5 sm:px-6`}
        >
          <h1 className={SHEET_TITLE}>{title}</h1>
          {children}
        </form>
      </div>
      <div aria-hidden="true" className="auth-harbor relative -z-1 min-h-[max(1rem,var(--safe-bottom))] w-full lg:hidden" />
    </div>
  );
}
