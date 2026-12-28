import { type ReactNode } from "react";

import { CHIP, FIELD, FIELD_ROW, Icon, ICON_BUTTON_SM, TONE, LIST_PANEL, FIELD_LABEL, PANEL, SECTION_TITLE } from "@pier/design/bits";

import { isImeComposing } from "../keyboard.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { useSession } from "./session.ts";

export const NOTE = "text-xs text-ink-500 dark:text-ink-400";
export const LIST = `mt-2.5 ${LIST_PANEL}`;
export const FORM_CARD =
  `${PANEL} mt-3 space-y-4 p-4`;
export const LABEL = FIELD_LABEL;
export const NAME_RULE = "Lower-case letters, digits, - and _.";

export function SearchIcon() {
  return <Icon name="search" className="pointer-events-none size-4 text-ink-400 dark:text-ink-500" />;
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
  readonly count?: number | string | undefined;
  readonly summary?: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h2 id={id} className={SECTION_TITLE}>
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
        <div className={`${FIELD_ROW} ml-auto max-w-full flex-wrap gap-1.5`}>{action}</div>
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
  const { refreshAfterMutation } = useSession();
  return (): void => {
    void refreshAfterMutation(
      queryPrefix("manage"),
      queryPrefix("runs"),
      queryPrefix("channels"),
      queryPrefix("actors"),
      queryPrefix("inbox"),
      queryPrefix("wakes"),
    );
  };
}
