import { Popover } from "@base-ui/react/popover";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { isImeComposing } from "../keyboard.ts";
import { filterTimeZoneOptions, listTimeZoneOptions, type TimeZoneOption } from "../time.ts";
import { FIELD, FIELD_HELP, Icon, ICON_BUTTON_SM } from "./bits.tsx";
import { MENU_ITEM, POP, SURFACE } from "./kit.tsx";
import { SearchIcon } from "./ManageShared.tsx";
import { useDisplayTimeZone } from "./session.ts";

export function DisplayTimeZoneSection() {
  const { preference, browser, setPreference } = useDisplayTimeZone();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();

  const options = useMemo(() => listTimeZoneOptions(browser), [browser]);
  const filtered = useMemo(() => filterTimeZoneOptions(options, query), [options, query]);

  const selectedLabel =
    preference === null
      ? `Browser default (${browser})`
      : (options.find((option) => option.value === preference)?.label ?? preference);

  const clampedHighlight = filtered.length === 0 ? -1 : Math.min(highlightedIndex, filtered.length - 1);

  const choose = useCallback(
    (option: TimeZoneOption) => {
      setPreference(option.value);
      setOpen(false);
      setQuery("");
    },
    [setPreference],
  );

  const handleOpenChange = (nextOpen: boolean): void => {
    setOpen(nextOpen);
    if (nextOpen) {
      setQuery("");
      const currentIdx = options.findIndex((option) => option.value === preference);
      setHighlightedIndex(currentIdx >= 0 ? currentIdx : 0);
    }
  };

  useEffect(() => {
    if (!open || clampedHighlight < 0) return;
    optionRefs.current[clampedHighlight]?.scrollIntoView({ block: "nearest" });
  }, [open, clampedHighlight]);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "ArrowDown") {
      if (filtered.length === 0) return;
      event.preventDefault();
      setHighlightedIndex((current) => (current + 1) % filtered.length);
      return;
    }
    if (event.key === "ArrowUp") {
      if (filtered.length === 0) return;
      event.preventDefault();
      setHighlightedIndex((current) => (current - 1 + filtered.length) % filtered.length);
      return;
    }
    if (event.key === "Enter") {
      const target = clampedHighlight >= 0 ? filtered[clampedHighlight] : undefined;
      if (target !== undefined) {
        event.preventDefault();
        choose(target);
      }
      return;
    }
    if (event.key === "Escape" && query !== "") {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      setHighlightedIndex(0);
    }
  };

  return (
    <section
      id="settings-time-zone"
      aria-labelledby="settings-time-zone-heading"
      className="py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
        <div className="min-w-0">
          <h3 id="settings-time-zone-heading" className="text-sm font-semibold">
            Time zone
          </h3>
          <p className={FIELD_HELP}>Applies to this browser.</p>
        </div>

        <Popover.Root open={open} onOpenChange={handleOpenChange}>
          <Popover.Trigger
            type="button"
            aria-label="Time zone"
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-controls={open ? listboxId : undefined}
            className="border border-line bg-paper inline-flex w-full min-w-0 items-center justify-between gap-2 px-2.5 py-1.5 pointer-coarse:min-h-11 text-left text-sm text-ink-900 select-none data-popup-open:border-ink-400 sm:w-auto sm:min-w-72 sm:max-w-full dark:text-ink-100"
          >
            <span className="truncate">{selectedLabel}</span>
            <Icon name="updown" className="size-3.5 shrink-0 text-ink-400" />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner className="z-50 outline-none" sideOffset={4} align="end">
              <Popover.Popup
                initialFocus={searchInputRef}
                className={`${SURFACE} ${POP} w-[min(22rem,calc(100vw-1.5rem))] p-1.5`}
              >
                <div className="relative flex items-center pb-1.5">
                  <span className="pointer-events-none absolute left-2.5 flex items-center">
                    <SearchIcon />
                  </span>
                  <input
                    ref={searchInputRef}
                    type="search"
                    aria-label="Search time zones"
                    placeholder="Search city or IANA name…"
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value);
                      setHighlightedIndex(0);
                    }}
                    onKeyDown={handleSearchKeyDown}
                    className={`${FIELD} w-full pl-8 [&::-webkit-search-cancel-button]:hidden ${query !== "" ? "pr-8" : ""}`}
                  />
                  {query !== "" && (
                    <button
                      type="button"
                      aria-label="Clear time zone search"
                      onClick={() => {
                        setQuery("");
                        setHighlightedIndex(0);
                        searchInputRef.current?.focus({ preventScroll: true });
                      }}
                      className={`${ICON_BUTTON_SM} absolute right-1`}
                    >
                      <Icon name="close" className="size-3.5" />
                    </button>
                  )}
                </div>

                <div
                  id={listboxId}
                  role="listbox"
                  aria-label="Time zones"
                  className="max-h-[min(18rem,var(--available-height))] overflow-y-auto"
                >
                  {filtered.length === 0 ? (
                    <p className="px-2 py-3 text-center text-xs text-ink-500 dark:text-ink-400">
                      No matching time zone.
                    </p>
                  ) : (
                    filtered.map((option, index) => {
                      const selected = option.value === preference;
                      const highlighted = index === clampedHighlight;
                      return (
                        <button
                          key={option.value ?? "__browser__"}
                          ref={(node) => {
                            optionRefs.current[index] = node;
                          }}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          onMouseEnter={() => setHighlightedIndex(index)}
                          onClick={() => choose(option)}
                          className={`${MENU_ITEM} w-full min-w-0 text-left ${
                            highlighted ? "bg-ink-100 dark:bg-ink-700" : ""
                          }`}
                        >
                          <span className="flex w-3.5 shrink-0 items-center justify-center text-ink-950 dark:text-ink-50">
                            {selected && <Icon name="check" className="size-3.5" />}
                          </span>
                          <span className="min-w-0 truncate">{option.label}</span>
                        </button>
                      );
                    })
                  )}
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </div>
    </section>
  );
}
