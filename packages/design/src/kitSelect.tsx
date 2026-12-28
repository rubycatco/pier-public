/**
 * The Kit's lists to pick from, `Select` and `SuggestInput`. They are apart from kit.tsx because nothing of the first
 * screen uses them and their part of Base UI is a fifth of it (T-1744): import them only from what loads later.
 */
import { Autocomplete } from "@base-ui/react/autocomplete";
import { Select as BaseSelect } from "@base-ui/react/select";
import { useRef, type ReactNode, type Ref } from "react";

import { Icon } from "./bits.tsx";
import { MENU_ITEM, POP, SURFACE } from "./kit.tsx";

export interface SelectOption<Value> {
  readonly value: Value;
  readonly label: string;
  readonly icon?: ReactNode | undefined;
  /** A shorter name in the trigger. The menu and typeahead keep the full label. */
  readonly triggerLabel?: string;
}

/**
 * One value out of a few. Give it the label that a visible one would say. Base UI is handed each
 * option's position rather than its value, so that an option whose value is null, such as
 * "nobody", is a choice like any other and not the absence of one.
 */
export function Select<const Value>({
  label,
  compactLabel,
  indicator = "updown",
  value,
  options,
  onChange,
  onOpenChange,
  disabled = false,
  className = "",
}: {
  readonly label: string;
  /** A phone-sized alternative for the selected value. The menu always shows the complete labels. */
  readonly compactLabel?: string | undefined;
  readonly indicator?: "updown" | "chevronDown";
  readonly value: Value;
  readonly options: readonly SelectOption<Value>[];
  /** The options say what the values are, as in `Segmented`. */
  onChange(value: NoInfer<Value>): void;
  onOpenChange?(open: boolean): void;
  readonly disabled?: boolean;
  /** For the trigger: its width and size. */
  readonly className?: string;
}) {
  const typing = useRef(false);
  const chosen = options.findIndex((option) => Object.is(option.value, value));
  const chosenOption = chosen === -1 ? undefined : options[chosen];
  return (
    <BaseSelect.Root<number>
      items={options.map((option, index) => ({ value: index, label: option.label }))}
      value={chosen === -1 ? null : chosen}
      disabled={disabled}
      {...(onOpenChange === undefined ? {} : { onOpenChange: (open: boolean) => onOpenChange(open) })}
      onValueChange={(index, details) => {
        // Base UI can reset a stale index as the options shrink. Only closed-trigger typeahead
        // also commits without a native event, synchronously inside the trigger's keydown.
        if (details.reason === "none" && details.event.target === null && !typing.current) return;
        const option = index === null ? undefined : options[index];
        if (option !== undefined) onChange(option.value);
      }}
    >
      <BaseSelect.Trigger
        aria-label={label}
        render={(props, state) => (
          <button
            type="button"
            {...props}
            onKeyDown={(event) => {
              typing.current = !state.open;
              try {
                props.onKeyDown?.(event);
              } finally {
                typing.current = false;
              }
            }}
          />
        )}
        className={`inline-flex min-w-0 items-center justify-between gap-1.5 border text-left transition-colors select-none data-disabled:opacity-55 data-popup-open:bg-ink-100 data-popup-open:outline-none dark:data-popup-open:bg-ink-800 ${className}`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {chosenOption?.icon}
          <BaseSelect.Value className={compactLabel === undefined ? "truncate" : "max-sm:sr-only sm:truncate"}>{chosenOption?.triggerLabel}</BaseSelect.Value>
          {compactLabel !== undefined && <span aria-hidden="true" className="truncate sm:hidden">{compactLabel}</span>}
        </span>
        <BaseSelect.Icon className="shrink-0 text-ink-400">
          <Icon name={indicator} className="size-3.5" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner className="z-50 outline-none" sideOffset={4} alignItemWithTrigger={false} align="start">
          <BaseSelect.Popup className={`${SURFACE} ${POP} min-w-[var(--anchor-width)] max-w-[calc(100vw-1rem)] p-1`}>
            <BaseSelect.List className="max-h-[min(20rem,var(--available-height))] overflow-y-auto pointer-coarse:max-h-[min(24rem,var(--available-height))]">
              {options.map((option, index) => (
                <BaseSelect.Item key={option.label} value={index} className={`${MENU_ITEM} min-w-0 pr-6`}>
                  <span className="w-3.5 shrink-0 text-ink-950 dark:text-ink-50">
                    <BaseSelect.ItemIndicator>
                      <Icon name="check" className="size-3.5" />
                    </BaseSelect.ItemIndicator>
                  </span>
                  {option.icon}
                  <BaseSelect.ItemText className="min-w-0 break-words">{option.label}</BaseSelect.ItemText>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}

/**
 * A text field that suggests from a list as it is typed into, such as the folders Docs are in; what is
 * typed need not be one of them.
 */
export function SuggestInput({
  label,
  value,
  onChange,
  suggestions,
  placeholder,
  disabled = false,
  className = "",
  inputRef,
}: {
  readonly label: string;
  readonly value: string;
  onChange(value: string): void;
  readonly suggestions: readonly string[];
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly inputRef?: Ref<HTMLInputElement> | undefined;
}) {
  return (
    <Autocomplete.Root items={suggestions} value={value} onValueChange={onChange} openOnInputClick>
      <Autocomplete.Input
        ref={inputRef}
        aria-label={label}
        placeholder={placeholder}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        className={className}
      />
      <Autocomplete.Portal>
        <Autocomplete.Positioner className="z-50 outline-none" sideOffset={4} align="start">
          <Autocomplete.Popup
            className={`${SURFACE} ${POP} max-h-[min(16rem,var(--available-height))] min-w-[var(--anchor-width)] max-w-[calc(100vw-1rem)] overflow-y-auto p-1 data-empty:hidden`}
          >
            <Autocomplete.List>
              {(suggestion: string) => (
                <Autocomplete.Item key={suggestion} value={suggestion} className={`${MENU_ITEM} min-w-0 break-all`}>
                  {suggestion}
                </Autocomplete.Item>
              )}
            </Autocomplete.List>
          </Autocomplete.Popup>
        </Autocomplete.Positioner>
      </Autocomplete.Portal>
    </Autocomplete.Root>
  );
}
