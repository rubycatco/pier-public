import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";

import { MAX_DOC_TITLE_LENGTH, type DocDto } from "@pier/shared/protocol";
import { ALERT, CONTENT_TITLE, CONTENT_TITLE_FIELD, FIELD, Icon, NOTICE, LINK_BUTTON, OUTLINE_BUTTON, QUIET_BUTTON } from "@pier/design/bits";
import { toasts } from "@pier/design/kit";
import { Select, type SelectOption } from "@pier/design/kitSelect";

import { checkDocFolderInput, knownDocFolders } from "../docs/docsIndex.ts";
import { createDocNamer, namersOf, UNTITLED, type DocNamer } from "../docs/docName.ts";
import { nameKeeper } from "../docs/nameKeeper.ts";
import type { NewDoc } from "../docs/newDoc.ts";
import { homeName, unmadeDocs, type NewDocHome } from "../docs/newDocDrafts.ts";
import { pages } from "../docs/pageLocks.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { DocFolderField } from "./DocFolder.tsx";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { useChannels, useDocs, useSession } from "./session.ts";
import { finishingOf, NOT_MADE, tellNotRenamed, untellNotRenamed, useEnded } from "./useDocSaver.ts";

/** What gives a Doc its names, all of them one after another, wherever they are typed. */
export function useDocNamer(info: DocDto, fresh?: NewDoc): DocNamer {
  const { api, newDocDrafts, refreshAfterMutation } = useSession();
  const [namer] = useState(() => {
    const namers = namersOf(newDocDrafts);
    const known = fresh?.namer ?? namers.get(info.ref);
    if (known !== undefined) return known;
    const next = createDocNamer(info.title, {
      ...nameKeeper(newDocDrafts, () => info.ref, pages),
      send: (title) => api.updateDoc(info.ref, { title }).then(() => void refreshAfterMutation(queryPrefix("docs"))),
      called: () => api.doc(info.ref).then(({ doc: { title } }) => title),
      onLost: (name, problem) => tellNotRenamed(info.ref, name, problem),
    });
    namers.set(info.ref, next);
    return next;
  });
  // Before the page is painted: the Doc may have got another name since the last visit.
  useLayoutEffect(() => {
    if (info.ref !== "") namer.seen(info.title);
  }, [namer, info.ref, info.title]);
  return namer;
}

/** A Doc's name, written where it stands (T-2148). Enter goes on to the text, and asks again for a name that was not taken. */
export function DocTitle({ namer, fresh, onDown }: { readonly namer: DocNamer; readonly fresh: NewDoc | undefined; onDown(): void }) {
  const { text, problem, kept } = useSyncExternalStore(namer.subscribe, namer.view);
  const field = useRef<HTMLTextAreaElement>(null);
  const ime = useCompositionTracker();
  useLayoutEffect(() => {
    if (fresh?.blank()) field.current?.focus({ preventScroll: true });
  }, [fresh]);
  useEffect(() => {
    namer.open();
    return () => namer.leave();
  }, [namer]);
  useLayoutEffect(() => {
    const element = field.current;
    if (element === null || CSS.supports("field-sizing", "content")) return;
    element.style.height = "0";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);
  return (
    <div className={`${CONTENT_TITLE} mt-3 text-ink-950 dark:text-ink-50`}>
      <textarea
        ref={field}
        data-doc-masthead-title
        rows={1}
        aria-label="Name of the Doc"
        placeholder={UNTITLED}
        maxLength={MAX_DOC_TITLE_LENGTH}
        value={text}
        className={CONTENT_TITLE_FIELD}
        onChange={(event) => namer.type(event.target.value.replaceAll("\n", " "), (event.nativeEvent as InputEvent).isComposing)}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={(event) => {
          ime.onCompositionEnd();
          namer.type(event.currentTarget.value, false);
        }}
        onKeyUp={ime.onKeyUp}
        onBlur={() => {
          ime.onBlur();
          namer.now();
        }}
        onKeyDown={(event) => {
          if (ime.isComposingKey(event.nativeEvent)) return;
          const { selectionStart, selectionEnd, value } = event.currentTarget;
          if (event.key !== "Enter" && !(event.key === "ArrowDown" && selectionStart === selectionEnd && selectionEnd === value.length)) return;
          event.preventDefault();
          namer.now(event.key === "Enter");
          onDown();
        }}
      />
      {problem !== undefined && (
        <p role="alert" className={`${ALERT} mt-1 font-sans text-sm font-normal`}>
          Not renamed: {problem} <button type="button" className={LINK_BUTTON} onClick={() => namer.now(true)}>Try again</button>
        </p>
      )}
      {!kept && <p role="alert" className={`${ALERT} mt-1 font-sans text-sm font-normal`}>This browser cannot keep the new name. Leave this page open until it is saved.</p>}
    </div>
  );
}

/** For a Home that is not known: the id of none. */
const CHOOSE = "";
/** A quiet button's words where they stood, once there is nothing to choose any more. */
const SAID = "inline-flex items-center gap-1.5 border border-transparent px-2 py-1 text-xs font-medium text-ink-700 dark:text-ink-300";

/** Who will see a new Doc and where it is kept, over its name, until it is made. It lies on the line that says so then, and still takes its room, so that nothing moves. */
export function NewDocPlaceLine({ fresh }: { readonly fresh: NewDoc }) {
  const place = useSyncExternalStore(fresh.subscribe, fresh.place);
  const open = useSyncExternalStore(fresh.subscribe, fresh.open);
  const made = useSyncExternalStore(fresh.subscribe, fresh.ref) !== undefined;
  const channels = useChannels().data?.channels ?? [];
  const docs = useDocs().data?.docs;
  const homes: NewDocHome[] = [...channels];
  // A direct conversation, or a channel that is not among them any more: it is said as it is.
  if (place.home && !homes.some(({ id }) => id === place.home?.id)) homes.push(place.home);
  const options: SelectOption<string | null>[] = [...(place.home === undefined ? [{ value: CHOOSE, label: "Choose who can see it" }] : []), { value: null, label: "Everyone can see it" }, ...homes.map((home) => ({ value: home.id, label: `Seen in ${homeName(home)}` }))];
  const chosen = place.home === undefined ? CHOOSE : (place.home?.id ?? null);
  /** While it is written. */
  const [folder, setFolder] = useState<string>();
  const folderField = useRef<HTMLInputElement>(null);
  const folderButton = useRef<HTMLButtonElement>(null);
  const naming = open && folder !== undefined;
  const ime = useCompositionTracker();
  const toButton = useRef(false);
  useLayoutEffect(() => {
    if (naming) folderField.current?.focus();
    else if (toButton.current) folderButton.current?.focus();
    toButton.current = false;
  }, [naming]);
  const done = (typed: string, byKey: boolean): void => {
    const check = checkDocFolderInput(typed);
    // One that cannot be used stays there with the reason, and holds the Doc back.
    if (!check.ok) return;
    fresh.put({ ...fresh.place(), folder: check.folder });
    toButton.current = byKey;
    setFolder(undefined);
    fresh.choosing(false);
  };
  return (
    <div data-new-doc-place className={`col-start-1 row-start-1 -ml-2 flex flex-wrap items-start gap-1 self-end print:hidden ${made ? "invisible" : ""}`}>
      {open ? (
        <Select
          label="Who can see the Doc"
          value={chosen}
          options={options}
          onOpenChange={fresh.choosing}
          onChange={(id) => {
            const home = homes.find((each) => each.id === id);
            if (id !== null && home === undefined) return;
            fresh.put({ ...place, home: home === undefined ? null : { id: home.id, kind: home.kind, name: home.name, target: home.target } });
          }}
          className={QUIET_BUTTON}
        />
      ) : <span className={SAID}>{options.find(({ value }) => value === chosen)?.label}</span>}
      {naming ? (
        <div
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onKeyUp={ime.onKeyUp}
          onBlur={(event) => {
            ime.onBlur();
            // Not on the way to one of the folders suggested, whose list is a part of this one.
            if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget?.closest("[role=listbox]") == null) done(folder, false);
          }}
          onKeyDown={(event) => {
            if (event.defaultPrevented || ime.isComposingKey(event.nativeEvent)) return;
            if (event.key === "Enter") done(folder, true);
            if (event.key === "Escape") done(place.folder ?? "", true);
          }}
        >
          <DocFolderField label="Folder of the Doc" value={folder} onChange={setFolder} folders={knownDocFolders(docs ?? [])} className="w-56" inputClassName={FIELD} inputRef={folderField} />
        </div>
      ) : open ? (
        <button
          ref={folderButton}
          type="button"
          title="The folder the Doc is kept in"
          className={QUIET_BUTTON}
          onClick={() => {
            fresh.choosing(true);
            setFolder(place.folder ?? "");
          }}
        >
          <Icon name="folder" className="size-3.5" />
          {place.folder ?? "Add to a folder"}
        </button>
      ) : place.folder !== null && (
        <span className={SAID}>
          <Icon name="folder" className="size-3.5" />
          {place.folder}
        </span>
      )}
    </div>
  );
}

/** The cursor stays where it is: a field that is left sends what is in it, and the writer asked for something else. */
const stay = (event: MouseEvent): void => event.preventDefault();

/** What was left another time. It goes nowhere by itself. */
function Left({ children, act, onAct, onDrop, ...marks }: { readonly children: ReactNode; readonly act: string; onAct(): void; onDrop(): void }) {
  return (
    <div {...marks} className={`${NOTICE} mb-4 flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs`}>
      <span className="line-clamp-2 min-w-0 flex-1 basis-60 wrap-anywhere">{children}</span>
      <span className="flex shrink-0 items-center gap-1.5">
        <button type="button" className={OUTLINE_BUTTON} onMouseDown={stay} onClick={onAct}>{act}</button>
        <button type="button" className={QUIET_BUTTON} onMouseDown={stay} onClick={onDrop}>Drop it</button>
      </span>
    </div>
  );
}

/** The name that the Doc did not get: it may be called something else since, so the writer says whether it still goes. */
export function OfferedName({ namer, docRef }: { readonly namer: DocNamer; readonly docRef: string }): ReactNode {
  const { offer, offerProblem } = useSyncExternalStore(namer.subscribe, namer.view);
  useEffect(namer.showOffers, [namer]);
  useEffect(() => {
    if (offer !== undefined) untellNotRenamed(docRef);
  }, [offer, docRef]);
  return offer !== undefined && (
    <Left data-offered-name act={offerProblem === undefined ? "Rename it" : "Try again"} onAct={namer.takeOffer} onDrop={namer.dropOffer}>
      {offerProblem === undefined ? <>You began another name for this Doc: “{offer}”</> : <span role="alert">{offerProblem} Not renamed to “{offer}”</span>}
    </Left>
  );
}

/** What was begun and never made. It is asked about while the page is empty. */
export function UnmadeDocs({ fresh, onResume }: { readonly fresh: NewDoc; onResume(): void }): ReactNode {
  const { docDrafts, newDocDrafts } = useSession();
  useSyncExternalStore(newDocDrafts.subscribe, newDocDrafts.getRevision);
  const ended = useEnded();
  const blank = useSyncExternalStore(fresh.subscribe, fresh.blank);
  // One left a moment ago may still be on its way.
  const offered = blank ? unmadeDocs(newDocDrafts, fresh.key()).find(({ key }) => !finishingOf(docDrafts).has(key)) : undefined;
  const offers = offered !== undefined;
  // The offer says what the notice says, and would be covered by it.
  useEffect(() => {
    if (offers) toasts.close(NOT_MADE);
  }, [offers, ended]);
  if (offered === undefined) return null;
  const { key, draft } = offered;
  const words = (draft.title.trim() || draft.content.trim()).split("\n")[0]!;
  return (
    <Left
      data-unmade-doc
      act="Go on with it"
      onAct={() => { fresh.resume(key, draft); onResume(); }}
      onDrop={() => newDocDrafts.clear(key, draft)}
    >
      {draft.sent ? "Pier did not say whether it made the Doc you began" : "You began a Doc that was not made"}: “{words}”
    </Left>
  );
}
