import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";

import {
  buildMentionSections,
  channelCompletionName,
  completionAt,
  insertCompletion,
  matchActors,
  matchChannels,
  type CompletionKind,
  type CompletionQuery,
} from "../messages/mention.ts";
import { computeMentionListMaxHeightPx } from "../pwa/viewport.ts";
import { AgentTag, Avatar, ChannelIcon, CHIP, TONE } from "./bits.tsx";
import { useCompositionTracker, useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { useActorsIn, useChannels, useKeyboardViewport, useSession } from "./session.ts";

type Field = HTMLTextAreaElement | HTMLInputElement;

export interface Mentions {
  /** Spread on the field: tracks the caret and input-method composition, and describes the list to assistive technology. */
  readonly fieldProps: {
    readonly onSelect: (event: SyntheticEvent<Field>) => void;
    readonly onCompositionStart: () => void;
    readonly onCompositionEnd: (event: SyntheticEvent<Field>) => void;
    readonly onKeyUp: () => void;
    readonly onBlur: () => void;
    readonly role: "combobox";
    readonly "aria-autocomplete": "list";
    readonly "aria-expanded": boolean;
    readonly "aria-controls": string;
    readonly "aria-activedescendant": string | undefined;
  };
  /** True when `event` belongs to an active or confirming input-method composition. */
  isComposingKey(event: KeyboardEvent<Field>): boolean;
  /** Call from the field's onChange, after taking its value. */
  onChange(event: ChangeEvent<Field>): void;
  /** Call first in the field's onKeyDown; true when it handled the key, and the field must not. */
  onKeyDown(event: KeyboardEvent<Field>): boolean;
  /** The list of `@` or `#` candidates; put it in a `relative` box around the field. It opens above. */
  readonly list: ReactNode;
}

/**
 * `@` and `#` completion for a field that writes to `target`: `@` offers those
 * a mention there reaches and puts `@handle ` in when one is picked; `#` offers
 * visible open channels (joined first) and puts `#name ` in. While `readOnly`
 * (the field's text is being sent), it offers nothing and changes nothing:
 * the send would clear what it put in.
 */
export function useMentions(
  target: string,
  field: RefObject<Field | null>,
  text: string,
  setText: (text: string) => void,
  readOnly: boolean,
): Mentions {
  const { me } = useSession();
  const keyboardViewport = useKeyboardViewport();
  const listId = useId();
  const [caret, setCaret] = useState<{ start: number; end: number }>();
  const composition = useCompositionTracker();
  /** The option picked out, for the query it was picked out in: a new query starts again from the top. */
  const [active, setActive] = useState<{ query: string; index: number }>();
  /** Where the completion Esc closed starts; it stays closed until the caret leaves it. */
  const [dismissed, setDismissed] = useState<{ kind: CompletionKind; start: number }>();
  const placeCaret = useRef<number | undefined>(undefined);
  const listRef = useRef<HTMLUListElement>(null);
  const scrollChoice = useRef<number | undefined>(undefined);

  const channels = useChannels().data?.channels;
  const channel = useMemo(() => {
    const found = channels?.find((entry) => entry.target === target || entry.id === target);
    return found === undefined
      ? undefined
      : { target: found.target, kind: (found.kind === "private" ? "private" : "channel") as "channel" | "private" };
  }, [channels, target]);

  const completion: CompletionQuery | undefined =
    caret === undefined || composition.composing ? undefined : completionAt(text, caret.start, caret.end);
  const isMention = completion?.kind === "mention";
  const isChannel = completion?.kind === "channel";
  const actors = useActorsIn(target, isMention);
  const others = (actors.data?.actors ?? []).filter((actor) => actor.id !== me.id);
  const actorMatches = isMention ? matchActors(others, completion.query) : [];
  const channelMatches = useMemo(
    () => (completion?.kind === "channel" ? matchChannels(channels ?? [], completion.query) : []),
    [channels, completion],
  );
  const matchCount = isChannel ? channelMatches.length : actorMatches.length;
  const isDismissed =
    completion !== undefined && dismissed?.kind === completion.kind && dismissed.start === completion.start;
  const open = !readOnly && completion !== undefined && !isDismissed && matchCount > 0;
  const queryKey = completion === undefined ? "" : `${completion.kind}:${completion.start}:${completion.query}`;
  const chosen = active?.query === queryKey ? Math.min(active.index, matchCount - 1) : 0;
  const sections = useMemo(
    () => (open && isMention ? buildMentionSections(actorMatches, channel) : []),
    [open, isMention, actorMatches, channel],
  );

  const outside = completion === undefined;
  useEffect(() => {
    if (outside) setDismissed(undefined);
  }, [outside]);

  useEscapeLayer(
    open,
    () => {
      if (completion !== undefined) setDismissed({ kind: completion.kind, start: completion.start });
      field.current?.focus({ preventScroll: true });
    },
    "overlay",
  );

  useLayoutEffect(() => {
    const at = placeCaret.current;
    const element = field.current;
    if (at === undefined || element === null) return;
    placeCaret.current = undefined;
    element.focus({ preventScroll: true });
    element.setSelectionRange(at, at);
  });

  useLayoutEffect(() => {
    if (open && listRef.current !== null) listRef.current.scrollTop = 0;
  }, [open, queryKey]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    if (!open || !keyboardViewport.keyboardOpen) {
      list.style.maxHeight = "";
      return;
    }
    const anchor = list.parentElement;
    if (anchor === null) return;
    const anchorTopPx = anchor.getBoundingClientRect().top;
    const rootTop = document.getElementById("root")?.getBoundingClientRect().top ?? 0;
    const headerBottom = anchor.closest("section, main")?.querySelector("header")?.getBoundingClientRect().bottom;
    const topBoundaryPx = Math.max(rootTop, headerBottom ?? rootTop);
    const maxHeight = computeMentionListMaxHeightPx({
      keyboardOpen: keyboardViewport.keyboardOpen,
      anchorTopPx,
      topBoundaryPx,
    });
    list.style.maxHeight = maxHeight === undefined ? "" : `${maxHeight}px`;
  }, [open, text, keyboardViewport]);

  useLayoutEffect(() => {
    const index = scrollChoice.current;
    if (index === undefined || !open) return;
    scrollChoice.current = undefined;
    if (index === 0 && listRef.current !== null) {
      listRef.current.scrollTop = 0;
      return;
    }
    document.getElementById(`${listId}-${index}`)?.scrollIntoView({ block: "nearest" });
  });

  const track = (element: Field): void => {
    setCaret({ start: element.selectionStart ?? 0, end: element.selectionEnd ?? 0 });
  };

  const pick = (value: string): void => {
    if (readOnly || completion === undefined) return;
    const done = insertCompletion(text, completion, value);
    setText(done.text);
    setCaret({ start: done.caret, end: done.caret });
    placeCaret.current = done.caret;
  };

  const optionId = (index: number): string => `${listId}-${index}`;

  return {
    fieldProps: {
      onSelect: (event) => track(event.currentTarget),
      onCompositionStart: () => composition.onCompositionStart(),
      onCompositionEnd: (event) => {
        composition.onCompositionEnd();
        track(event.currentTarget);
      },
      onKeyUp: () => composition.onKeyUp(),
      onBlur: () => composition.onBlur(),
      role: "combobox",
      "aria-autocomplete": "list",
      "aria-expanded": open,
      "aria-controls": listId,
      "aria-activedescendant": open ? optionId(chosen) : undefined,
    },
    isComposingKey: (event) => composition.isComposingKey(event.nativeEvent),
    onChange: (event) => track(event.currentTarget),
    onKeyDown: (event) => {
      // While an input method is composing, its keys pick its candidates.
      if (!open || completion === undefined || composition.isComposingKey(event.nativeEvent)) return false;
      const { key } = event;
      if (key === "ArrowDown" || key === "ArrowUp") {
        const step = key === "ArrowDown" ? 1 : -1;
        const next = (chosen + step + matchCount) % matchCount;
        scrollChoice.current = next;
        setActive({ query: queryKey, index: next });
      } else if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        (key === "Enter" || key === "Tab")
      ) {
        const selectedChannel = channelMatches[chosen];
        const picked = isChannel
          ? selectedChannel === undefined
            ? undefined
            : channelCompletionName(selectedChannel)
          : actorMatches[chosen]?.handle;
        if (picked === undefined) return false;
        pick(picked);
      } else if (key === "Escape") {
        setDismissed({ kind: completion.kind, start: completion.start });
      } else {
        return false;
      }
      event.preventDefault();
      return true;
    },
    list: (
      <ul
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label={isChannel ? "Channel" : "Mention"}
        data-completion-kind={open ? completion.kind : undefined}
        hidden={!open}
        className="absolute inset-x-0 bottom-full z-20 mb-1.5 max-h-64 w-full overflow-y-auto rounded-xl border border-ink-200 bg-white p-1 shadow-lg dark:border-ink-700 dark:bg-ink-900"
      >
        {open &&
          isChannel &&
          channelMatches.map((entry, index) => {
            const name = channelCompletionName(entry);
            if (name === undefined) return null;
            const kind = entry.kind === "private" ? "private" : "channel";
            const selected = index === chosen;
            return (
              <li
                key={entry.id}
                id={optionId(index)}
                role="option"
                aria-selected={selected}
                data-channel-option={name}
                // Keep the focus, and with it the caret, in the field.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick(name)}
                onMouseEnter={() => setActive({ query: queryKey, index })}
                className={`flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 pointer-coarse:min-h-11 text-sm ${
                  selected ? "bg-ink-100 dark:bg-ink-800" : "hover:bg-ink-50 dark:hover:bg-ink-800/50"
                }`}
              >
                <ChannelIcon kind={kind} className="size-4 shrink-0 text-ink-400 dark:text-ink-500" />
                <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
                {kind === "private" && <span className="sr-only"> (private channel)</span>}
              </li>
            );
          })}
        {open &&
          isMention &&
          sections.map((section) => (
            <Fragment key={section.key}>
              {section.heading !== undefined && (
                <li
                  role="presentation"
                  aria-hidden="true"
                  data-mention-section={section.key}
                  className={
                    section.key === "outside"
                      ? `px-2.5 pb-1 text-[11px] font-semibold text-amber-800 select-none dark:text-amber-300 ${
                          section.divided
                            ? "mt-1 border-t border-dashed border-ink-200 pt-2 dark:border-ink-700"
                            : "pt-1"
                        }`
                      : "px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-ink-500 select-none dark:text-ink-400"
                  }
                >
                  {section.heading}
                </li>
              )}
              {section.options.map((item) => {
                const { actor, index, outside: outsideChannel, badge } = item;
                const selected = index === chosen;
                const rowStyle = outsideChannel
                  ? selected
                    ? "mt-0.5 bg-amber-100/85 ring-1 ring-amber-500/35 ring-inset dark:bg-amber-900/45 dark:ring-amber-400/35"
                    : "mt-0.5 bg-amber-50/55 ring-1 ring-amber-500/15 ring-inset hover:bg-amber-100/50 dark:bg-amber-950/25 dark:ring-amber-400/15 dark:hover:bg-amber-950/40"
                  : selected
                    ? "bg-ink-100 dark:bg-ink-800"
                    : "hover:bg-ink-50 dark:hover:bg-ink-800/50";
                return (
                  <li
                    key={actor.id}
                    id={optionId(index)}
                    role="option"
                    aria-selected={selected}
                    data-mention-outside={outsideChannel ? "true" : undefined}
                    // Keep the focus, and with it the caret, in the field.
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => pick(actor.handle)}
                    onMouseEnter={() => setActive({ query: queryKey, index })}
                    className={`flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 pointer-coarse:min-h-11 text-sm ${rowStyle}`}
                  >
                    <span className={outsideChannel ? "shrink-0 opacity-80" : "shrink-0"}>
                      <Avatar handle={actor.handle} agent={actor.kind === "agent"} size="small" seed={actor.avatar_seed} />
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-medium">@{actor.handle}</span>
                      {actor.display_name !== actor.handle && (
                        <span className="ml-1.5 text-ink-500 dark:text-ink-400">{actor.display_name}</span>
                      )}
                    </span>
                    {badge !== undefined && (
                      <span
                        data-mention-side-effect={badge.tone}
                        className={`${CHIP} shrink-0 ${badge.tone === "amber" ? TONE.amber : TONE.neutral}`}
                      >
                        {badge.text}
                      </span>
                    )}
                    {actor.kind === "agent" && <AgentTag />}
                  </li>
                );
              })}
            </Fragment>
          ))}
      </ul>
    ),
  };
}
