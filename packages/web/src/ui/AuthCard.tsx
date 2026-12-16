import type { FormEvent, ReactNode } from "react";

import { Wordmark } from "./bits.tsx";

/** The card the sign-in page uses, for the pages an emailed link opens. */
export function AuthCard({ title, children, onSubmit }: { readonly title: string; readonly children: ReactNode; onSubmit?(event: FormEvent): void }) {
  return (
    <div className="flex h-full flex-col items-center overflow-y-auto bg-ink-100 px-4 pt-[max(1rem,var(--safe-top))] pb-[max(1rem,var(--safe-bottom))] dark:bg-ink-950">
      <div className="my-auto flex w-full max-w-sm flex-col items-center">
        <p className="mb-6">
          <Wordmark large />
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit?.(event);
          }}
          className="w-full rounded-2xl bg-white p-5 shadow-sm ring-1 ring-ink-200 sm:p-7 dark:bg-ink-900 dark:ring-ink-800"
        >
          <h1 className="font-sans text-xl leading-tight font-semibold tracking-tight">{title}</h1>
          {children}
        </form>
      </div>
    </div>
  );
}
