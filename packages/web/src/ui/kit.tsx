/**
 * Pier's interactive parts, on Base UI: it brings keyboard handling, focus, ARIA and positioning;
 * the look is ours, from the same tokens as everything else. Reach for these before hand-rolling
 * a popup.
 */
import { Autocomplete } from "@base-ui/react/autocomplete";
import { Dialog } from "@base-ui/react/dialog";
import { Menu } from "@base-ui/react/menu";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Toast } from "@base-ui/react/toast";
import { Tooltip } from "@base-ui/react/tooltip";
import { useEffect, useRef, useState, type ComponentProps, type ReactElement, type ReactNode, type Ref } from "react";

import type { IconName } from "./icons.ts";
import { ALERT_TEXT, FIELD, Icon, ICON_BUTTON, ICON_BUTTON_SM } from "./bits.tsx";

/** Every popup's surface: paper on paper, lifted by a hairline and a soft shadow. */
export const SURFACE =
  "rounded-xl border border-ink-200 bg-paper text-ink-900 shadow-[0_8px_24px_-6px_oklch(21.6%_0.017_255/0.16),0_1px_0_0_oklch(21.6%_0.017_255/0.04)] outline-none dark:border-ink-700 dark:bg-ink-800 dark:text-ink-100 dark:shadow-[0_8px_24px_-6px_rgb(0_0_0/0.5)]";
/** Popups fade and settle in, and back out. */
export const POP =
  "origin-[var(--transform-origin)] transition-[scale,opacity] duration-100 ease-out data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0";
export const MENU_ITEM =
  "flex cursor-default items-center gap-2.5 rounded-lg px-2.5 py-1.5 pointer-coarse:min-h-11 text-sm outline-none select-none data-disabled:opacity-55 data-highlighted:bg-ink-100 dark:data-highlighted:bg-ink-700";

/** The providers the parts below need; once, around the signed-in page. */
export function KitProvider({ children }: { readonly children: ReactNode }) {
  return (
    <Toast.Provider toastManager={toasts} timeout={8000} limit={3}>
      <Tooltip.Provider delay={400} closeDelay={0}>
        {children}
      </Tooltip.Provider>
      <Toasts />
    </Toast.Provider>
  );
}

export interface SelectOption<Value> {
  readonly value: Value;
  readonly label: string;
  readonly icon?: ReactNode | undefined;
  /** A shorter name in the trigger. The menu and typeahead keep the full label. */
  readonly triggerLabel?: string;
}

/**
 * The browser's own select in a form, for a choice that has to work before the page's effects have run. WebKit gives it
 * round corners whatever its radius is, so its look is off and the arrow is ours.
 */
export function NativeSelect(props: Omit<ComponentProps<"select">, "className">) {
  return (
    <span className="relative inline-flex max-w-full min-w-0">
      <select {...props} className={`peer ${FIELD} w-full appearance-none pr-8`} />
      <Icon name="updown" className="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-ink-400 peer-disabled:opacity-55" />
    </span>
  );
}

/**
 * One value out of a few. Give it the label that a visible one would say. Base UI is handed each
 * option's position rather than its value, so that an option whose value is null, such as
 * "nobody", is a choice like any other and not the absence of one.
 */
export function Select<Value>({
  label,
  compactLabel,
  indicator = "updown",
  value,
  options,
  onChange,
  disabled = false,
  className = "",
}: {
  readonly label: string;
  /** A phone-sized alternative for the selected value. The menu always shows the complete labels. */
  readonly compactLabel?: string | undefined;
  readonly indicator?: "updown" | "chevronDown";
  readonly value: Value;
  readonly options: readonly SelectOption<Value>[];
  onChange(value: Value): void;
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
            <BaseSelect.List className="max-h-[min(20rem,var(--available-height))] overflow-y-auto">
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

/** A label shown on hover or focus, for a control whose icon says it already: it repeats its aria-label. */
export function Tip({ label, children, sideOffset = 6 }: { readonly label: string; readonly children: ReactElement; readonly sideOffset?: number | undefined }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner sideOffset={sideOffset} className="z-50">
          <Tooltip.Popup
            className={`${POP} max-w-[calc(100vw-1rem)] rounded-md bg-ink-900 px-2 py-1 text-xs font-medium break-words text-ink-50 shadow-sm dark:bg-ink-100 dark:text-ink-900`}
          >
            {label}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/** The icon's label names the link and its tip. The count's label explains the number, e.g. "3 at work". */
export interface PlaceLink {
  readonly href: string;
  readonly label: string;
  readonly icon: IconName;
  readonly current: boolean;
  readonly count?: { readonly value: number; readonly label: string } | undefined;
}

/** Give each destination equal room in a row or a vertical rail. */
export function PlaceLinks({ label: groupLabel, links, className = "", tipOffset, vertical = false }: {
  readonly vertical?: boolean;
  readonly label: string;
  readonly links: readonly PlaceLink[];
  readonly className?: string;
  readonly tipOffset?: number;
}) {
  return (
    <nav aria-label={groupLabel} className={`grid shrink-0 ${vertical ? "auto-rows-[2.375rem]" : "h-[36px] auto-cols-fr grid-flow-col px-1.5"} ${className}`}>
      {links.map(({ href, label, icon, current, count }) => {
        const name = count ? `${label}, ${count.label}` : label;
        return (
          <Tip key={href} label={name} sideOffset={tipOffset}>
            <a
              href={href}
              aria-current={current ? "page" : undefined}
              aria-label={name}
              className="group/place relative flex min-w-0 items-center justify-center text-ink-700 outline-none hover:text-signal-700 focus-visible:text-signal-700 aria-[current=page]:text-signal-700 dark:text-ink-200 dark:hover:text-signal-300 dark:focus-visible:text-signal-300 dark:aria-[current=page]:text-signal-300"
            >
              <span
                data-place-name=""
                className="relative flex h-6 items-center gap-0.5 rounded-xs px-0.5 outline-focus group-focus-visible/place:outline-2 group-focus-visible/place:outline-offset-2 group-focus-visible/place:outline-solid group-aria-[current=page]/place:after:absolute group-aria-[current=page]/place:after:inset-x-0 group-aria-[current=page]/place:after:-bottom-px group-aria-[current=page]/place:after:h-0.5 group-aria-[current=page]/place:after:bg-current"
              >
                <Icon name={icon} />
                {count && <span className="text-[11px] leading-4 font-semibold tabular-nums">{count.value}</span>}
              </span>
            </a>
          </Tip>
        );
      })}
    </nav>
  );
}

export interface MenuAction {
  readonly label: string;
  /** Reddens it: it gives something up. */
  readonly danger?: boolean;
  /** Skips returning focus to the menu trigger on close when `onSelect` moves focus into a dialog or pane. */
  readonly handsOffFocus?: boolean;
  onSelect(): void;
}

/** What is less often wanted, behind a "More" button. Nothing when there is nothing to offer. */
export function MoreMenu({
  label,
  actions,
  disabled = false,
  align = "start",
  triggerClassName = "",
  triggerRef,
}: {
  readonly label: string;
  readonly actions: readonly MenuAction[];
  readonly disabled?: boolean;
  readonly align?: "start" | "end";
  readonly triggerClassName?: string;
  readonly triggerRef?: Ref<HTMLButtonElement> | undefined;
}) {
  const handingOffFocusRef = useRef(false);
  if (actions.length === 0) return null;
  const triggerBase = /\bsize-6\b/.test(triggerClassName) ? ICON_BUTTON_SM : ICON_BUTTON;
  return (
    <Menu.Root
      onOpenChange={(open) => {
        if (open) handingOffFocusRef.current = false;
      }}
    >
      <Tip label={label}>
        <Menu.Trigger
          ref={triggerRef}
          aria-label={label}
          disabled={disabled}
          className={`${triggerBase} data-popup-open:bg-ink-100 dark:data-popup-open:bg-ink-800 ${triggerClassName}`}
        >
          <Icon name="more" />
        </Menu.Trigger>
      </Tip>
      <Menu.Portal>
        <Menu.Positioner className="z-50 outline-none" sideOffset={4} align={align}>
          <Menu.Popup
            finalFocus={() => !handingOffFocusRef.current}
            className={`${SURFACE} ${POP} min-w-44 max-w-[calc(100vw-1rem)] p-1`}
          >
            {actions.map((action) => (
              <Menu.Item
                key={action.label}
                onClick={() => {
                  handingOffFocusRef.current = action.handsOffFocus === true;
                  action.onSelect();
                }}
                className={`${MENU_ITEM} ${action.danger === true ? `${ALERT_TEXT} data-highlighted:bg-amber-50 dark:data-highlighted:bg-amber-950/60` : ""}`}
              >
                {action.label}
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/**
 * A dialog's scrolling body. While more lies below what is shown, its bottom edge fades out, so a row cut off there
 * reads as "scroll for more" rather than as the end (T-575).
 */
function DialogBody({ children }: { readonly children: ReactNode }) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setMore(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 1));
    };
    measure();
    const resized = new ResizeObserver(measure);
    resized.observe(scroller);
    const changed = new MutationObserver(measure);
    changed.observe(scroller, { childList: true, subtree: true, characterData: true });
    scroller.addEventListener("scroll", measure, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      resized.disconnect();
      changed.disconnect();
      scroller.removeEventListener("scroll", measure);
    };
  }, []);
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollerRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {children}
      </div>
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-x-0 bottom-0 h-10 rounded-b-xl bg-linear-to-t from-paper to-transparent transition-opacity duration-150 ${more ? "opacity-100" : "opacity-0"}`}
      />
    </div>
  );
}

/** A modal sheet centered over the workspace, dismissed by Escape, the backdrop, or its Close button. */
const DEFAULT_POPUP =
  "max-h-[min(36rem,calc(var(--app-height,100dvh)-1.5rem-var(--safe-top)-var(--safe-bottom)))] max-w-lg sm:max-h-[min(38rem,calc(var(--app-height,100dvh)-2rem))]";
const MEDIUM_POPUP = DEFAULT_POPUP.replace("max-w-lg", "max-w-2xl");
const WIDE_POPUP =
  "h-[calc(var(--app-height,100dvh)-1.5rem-var(--safe-top)-var(--safe-bottom))] max-w-[min(120rem,100%)] sm:h-[calc(var(--app-height,100dvh)-2rem)]";

export function ModalDialog({
  open,
  onClose,
  title,
  subtitle,
  actions,
  initialFocus,
  finalFocus,
  size = "default",
  children,
  footer,
}: {
  readonly open: boolean;
  onClose(): void;
  /** `wide`: nearly the whole window, for a large canvas such as a timeline; the whole screen on a phone. `medium`: wider than default, for rows of figures side by side. */
  readonly size?: "default" | "medium" | "wide";
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly actions?: ReactNode;
  readonly initialFocus?: Dialog.Popup.Props["initialFocus"];
  readonly finalFocus?: Dialog.Popup.Props["finalFocus"];
  readonly children: ReactNode;
  /** Actions here stay visible without covering controls in the scrolling body. */
  readonly footer?: ReactNode;
}) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-ink-950/40 backdrop-blur-[1px] transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 dark:bg-ink-950/65" />
        <Dialog.Viewport className="fixed inset-x-0 top-[var(--app-offset-top,0px)] z-50 flex h-[var(--app-height,100dvh)] items-center justify-center pt-[max(0.75rem,var(--safe-top))] pr-[max(0.75rem,var(--safe-right))] pb-[max(0.75rem,var(--safe-bottom))] pl-[max(0.75rem,var(--safe-left))] sm:p-4">
          <Dialog.Popup
            aria-modal="true"
            initialFocus={initialFocus}
            finalFocus={finalFocus}
            className={`${SURFACE} flex w-full flex-col overflow-hidden transition-[scale,opacity] duration-150 ease-out data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0 ${size === "wide" ? WIDE_POPUP : size === "medium" ? MEDIUM_POPUP : DEFAULT_POPUP}`}
          >
            <header className="flex shrink-0 items-start justify-between gap-3 border-b border-ink-200 px-4 py-3 dark:border-ink-700/80">
              <div className="min-w-0 flex-1">
                <Dialog.Title className="text-base leading-snug font-semibold tracking-tight break-words">{title}</Dialog.Title>
                {subtitle !== undefined && (
                  <Dialog.Description render={<div />} className="mt-1 text-[13px] leading-5 break-words text-ink-600 dark:text-ink-300">
                    {subtitle}
                  </Dialog.Description>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {actions}
                <Dialog.Close aria-label="Close" className={`${ICON_BUTTON} -my-1 -mr-1.5`}>
                  <Icon name="close" />
                </Dialog.Close>
              </div>
            </header>
            <DialogBody>{children}</DialogBody>
            {footer}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Toasts, from anywhere, at the top right, clear of the composer: what an action did elsewhere on the page, or why it did not. */
export const toasts = Toast.createToastManager();

/** An action failed where there is no form to say so beside it. */
export function reportFailure(what: string, why: string): void {
  toasts.add({ title: what, description: why, type: "error", priority: "high" });
}

function Toasts() {
  const { toasts: shown } = Toast.useToastManager();
  return (
    <Toast.Portal>
      <Toast.Viewport className="fixed top-[calc(var(--app-offset-top,0px)+max(1rem,calc(var(--safe-top)+0.5rem)))] right-[max(1rem,calc(var(--safe-right)+0.5rem))] z-50 flex w-[calc(100vw-2rem-var(--safe-left)-var(--safe-right))] flex-col gap-2 sm:w-[22rem]">
        {shown.map((toast) => (
          <Toast.Root
            key={toast.id}
            toast={toast}
            className={`${SURFACE} relative flex items-start gap-3 py-2.5 pr-2 pl-3.5 transition-[opacity,translate] duration-200 ease-out data-ending-style:-translate-y-2 data-ending-style:opacity-0 data-starting-style:-translate-y-2 data-starting-style:opacity-0`}
          >
            <span aria-hidden="true" className={`mt-1.5 size-2 shrink-0 rounded-full ${toast.type === "error" ? "bg-amber-500" : "bg-ink-900 dark:bg-ink-50"}`} />
            <div className="min-w-0 flex-1">
              <Toast.Title className="text-sm font-medium" />
              <Toast.Description className="mt-0.5 text-sm break-words text-ink-600 dark:text-ink-300" />
            </div>
            <Toast.Close aria-label="Dismiss" className={ICON_BUTTON}>
              <Icon name="close" className="size-3.5" />
            </Toast.Close>
          </Toast.Root>
        ))}
      </Toast.Viewport>
    </Toast.Portal>
  );
}
