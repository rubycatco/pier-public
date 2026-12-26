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
  type MouseEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";

import { MENTION_ALL } from "@pier/shared/protocol";
import { AgentTag, ChannelIcon, CHIP, TONE } from "@pier/design/bits";
import { MENU_ITEM, SURFACE } from "@pier/design/kit";

import {
  buildMentionSections,
  channelCompletionName,
  completionAt,
  everyoneOption,
  insertCompletion,
  matchActors,
  matchChannels,
  offlineAgents,
  type CompletionKind,
  type CompletionQuery,
} from "../messages/mention.ts";
import { computeMentionListMaxHeightPx } from "../pwa/viewport.ts";
import { Avatar } from "./Avatar.tsx";
import { useCompositionTracker, useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { useActorsIn, useChannels, useKeyboardViewport, useRunners, useSession } from "./session.ts";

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
  const { me, canSend } = useSession();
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
  // `@all` (T-402): above the people only once the query is `all` itself.
  const everyone = isMention ? everyoneOption(completion.query, others, me) : undefined;
  const actorOffset = everyone?.first === true ? 1 : 0;
  const everyoneIndex = everyone === undefined ? undefined : everyone.first ? 0 : actorMatches.length;
  const channelMatches = isChannel ? matchChannels(channels ?? [], completion.query) : [];
  const matchCount = isChannel ? channelMatches.length : actorMatches.length + (everyone === undefined ? 0 : 1);
  const isDismissed =
    completion !== undefined && dismissed?.kind === completion.kind && dismissed.start === completion.start;
  const open = !readOnly && completion !== undefined && !isDismissed && matchCount > 0;
  // As in the agent details pane, one computer list covers all the agents. Never show a stale result on reopening.
  const canList = me.kind === "human" ? me.role === "owner" : me.role === "admin";
  const showComputers = open && canSend && canList && actorMatches.some((actor) => actor.kind === "agent");
  const computers = useRunners({ enabled: showComputers, poll: false });
  const runners = showComputers && computers.isSuccess && !computers.isFetching ? computers.data.runners : undefined;
  const offline = useMemo(() => offlineAgents(runners), [runners]);
  const queryKey = completion === undefined ? "" : `${completion.kind}:${completion.start}:${completion.query}`;
  const chosen = active?.query === queryKey ? Math.min(active.index, matchCount - 1) : 0;
  const sections = open && isMention ? buildMentionSections(actorMatches, channel, actorOffset) : [];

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

  function optionProps(index: number, value: string) {
    return {
      id: optionId(index),
      role: "option",
      "aria-selected": index === chosen,
      "data-highlighted": index === chosen ? "" : undefined,
      className: MENU_ITEM,
      // Keep the focus, and with it the caret, in the field.
      onMouseDown: (event: MouseEvent<HTMLLIElement>) => event.preventDefault(),
      onClick: () => pick(value),
      onMouseEnter: () => setActive({ query: queryKey, index }),
    };
  }

  const everyoneRow =
    everyone === undefined || everyoneIndex === undefined ? null : (
      <li
        key={MENTION_ALL}
        {...optionProps(everyoneIndex, MENTION_ALL)}
        data-mention-all={everyone.count}
      >
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">@{MENTION_ALL}</span>
          <span className="ml-1.5 text-ink-500 dark:text-ink-400">Everyone in {channel?.target ?? "this channel"}</span>
        </span>
        <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>
          {everyone.count} {everyone.count === 1 ? "member" : "members"}
        </span>
      </li>
    );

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
          : chosen === everyoneIndex
            ? MENTION_ALL
            : actorMatches[chosen - actorOffset]?.handle;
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
        className={`${SURFACE} @container absolute inset-x-0 bottom-full z-20 mb-2 max-h-64 w-full overflow-y-auto p-1`}
      >
        {open &&
          isChannel &&
          channelMatches.map((entry, index) => {
            const name = channelCompletionName(entry);
            if (name === undefined) return null;
            const kind = entry.kind === "private" ? "private" : "channel";
            return (
              <li key={entry.id} {...optionProps(index, name)} data-channel-option={name}>
                <ChannelIcon kind={kind} className="size-4 shrink-0 text-ink-400 dark:text-ink-500" />
                <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
                {kind === "private" && <span className="sr-only"> (private channel)</span>}
              </li>
            );
          })}
        {open && isMention && everyone?.first === true && everyoneRow}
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
                            ? "mt-1 border-t border-dashed border-hairline pt-2"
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
                const agent = actor.kind === "agent";
                const description = agent ? actor.description?.trim() : undefined;
                return (
                  <li
                    key={actor.id}
                    {...optionProps(index, actor.handle)}
                    data-mention-outside={outsideChannel ? "true" : undefined}
                  >
                    <span className={outsideChannel ? "shrink-0 opacity-80" : "shrink-0"}>
                      <Avatar handle={actor.handle} agent={agent} size="small" seed={actor.avatar_seed} />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="max-w-full truncate @xl:max-w-2/5 @xl:min-w-32">
                        <span className="font-medium">@{actor.handle}</span>
                        {actor.display_name !== actor.handle && (
                          <span className="text-ink-500 dark:text-ink-400"> {actor.display_name}</span>
                        )}
                      </span>
                      {description && (
                        <span
                          title={description}
                          className="order-last basis-full truncate text-[13px] text-ink-600 @xl:order-none @xl:flex-1 dark:text-ink-300"
                        >
                          {description}
                        </span>
                      )}
                      {agent && offline.has(actor.handle) && (
                        <span className={`${CHIP} ${TONE.neutral}`}>Computer offline</span>
                      )}
                      {badge !== undefined && (
                        <span
                          data-mention-side-effect={badge.tone}
                          className={`${CHIP} ml-auto ${badge.tone === "amber" ? TONE.amber : TONE.neutral}`}
                        >
                          {badge.text}
                        </span>
                      )}
                      {agent && (description ? <span className="sr-only">agent</span> : <AgentTag />)}
                    </span>
                  </li>
                );
              })}
            </Fragment>
          ))}
        {open && isMention && everyone?.first === false && everyoneRow}
      </ul>
    ),
  };
}
