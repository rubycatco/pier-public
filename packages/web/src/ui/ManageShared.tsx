import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode } from "react";

import { isImeComposing } from "../keyboard.ts";
import { CHIP, FIELD, Icon, ICON_BUTTON_SM, TONE } from "./bits.tsx";

export const NOTE = "text-xs text-ink-500 dark:text-ink-400";
export const LIST =
  "mt-2.5 divide-y divide-ink-200/80 overflow-hidden rounded-lg border border-ink-200 bg-white shadow-2xs dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950/60";
export const FORM_CARD =
  "mt-3 space-y-3 rounded-lg border border-ink-200 bg-ink-50/85 p-3.5 shadow-2xs dark:border-ink-800 dark:bg-ink-900/60";
export const LABEL = "block text-xs font-medium text-ink-600 dark:text-ink-400";
export const NAME_RULE = "Lower-case letters, digits, - and _.";

export const DOT_BG: Readonly<Record<"emerald" | "amber" | "muted" | "missing", string>> = {
  emerald: "bg-emerald-500",
  amber: "bg-amber-500",
  muted: "bg-ink-300 dark:bg-ink-600",
  missing: "bg-amber-500",
};

export function SearchIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="pointer-events-none size-4 shrink-0 text-ink-400 dark:text-ink-500"
    >
      <circle cx={11} cy={11} r={7} />
      <path d="M20 20l-3.8-3.8" />
    </svg>
  );
}

export function SectionHead({
  id,
  title,
  count,
  summary,
  action,
}: {
  readonly id: string;
  readonly title: string;
  readonly count?: number | undefined;
  readonly summary?: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h2 id={id} className="text-[15px] font-semibold">
          {title}
        </h2>
        {count !== undefined && (
          <span className={`${CHIP} font-mono tabular-nums ${TONE.neutral}`}>
            {count}
          </span>
        )}
        {summary}
      </div>
      {action !== undefined && action !== false && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">{action}</div>
      )}
    </div>
  );
}

export function FilterSearchInput({
  label,
  placeholder,
  value,
  onChange,
}: {
  readonly label: string;
  readonly placeholder: string;
  readonly value: string;
  onChange(next: string): void;
}) {
  return (
    <div className="relative flex min-w-0 flex-1 basis-56 items-center">
      <span className="pointer-events-none absolute left-2.5 flex items-center">
        <SearchIcon />
      </span>
      <input
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && value !== "" && !isImeComposing(event.nativeEvent)) {
            event.preventDefault();
            event.stopPropagation();
            onChange("");
          }
        }}
        className={`${FIELD} w-full pl-8 ${value !== "" ? "pr-8" : ""}`}
      />
      {value !== "" && (
        <button
          type="button"
          aria-label={`Clear ${label.toLowerCase()}`}
          onClick={() => onChange("")}
          className={`${ICON_BUTTON_SM} absolute right-1`}
        >
          <Icon name="close" className="size-3.5" />
        </button>
      )}
    </div>
  );
}

/** After a change: the lists on this page, live Runs, and the sidebar's are asked for again. */
export function useRefresh() {
  const queries = useQueryClient();
  return (): void => {
    for (const queryKey of [["manage"], ["runs"], ["channels"], ["actors"], ["inbox"], ["wakes"]]) {
      void queries.invalidateQueries({ queryKey });
    }
  };
}
