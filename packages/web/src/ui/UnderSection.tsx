/**
 * A section of a Doc, open under the line that names it (T-1724): only the reader sees it there, and it is that Doc's
 * own text. A change is saved to that Doc, with its permission, versions and conflicts; a comment is a comment there.
 * Where the link found the section by its number alone, because its heading is gone, it can be read but not changed
 * from here: the reader first has to see where it is.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Components } from "react-markdown";

import { ALERT, FIELD, Icon, ICON_BUTTON_SM, LINK, QUIET_BUTTON } from "@pier/design/bits";
import { toasts } from "@pier/design/kit";

import { ApiError } from "../api/client.ts";
import { docSelectionOffer } from "../docs/docCommentPopup.ts";
import { hasDocCommentText } from "../docs/docCommentDrafts.ts";
import { findDocSection, sectionLead, sectionMarkdown } from "../docs/docSection.ts";
import type { DocEditDraft } from "../docs/docEditDrafts.ts";
import { checkQuote } from "../docs/docPage.ts";
import { selectedSpan } from "../docs/docSelection.ts";
import { hasUnsavedDocDraft } from "../docs/lateSaves.ts";
import { sectionLandingNote } from "../docs/sectionLanding.ts";
import { createDocReadingScope, extractDocOutline } from "../docs/toc.ts";
import type { UnderGuard, UnderSectionItem } from "../docs/docUnder.ts";
import { Markdown } from "../messages/Markdown.tsx";
import { hashForDoc } from "../routes.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { DocCommentComposer } from "./DocCommentComposer.tsx";
import { CancelButton, SaveButton, SaveProblem, useDocSave } from "./docSave.tsx";
import { useCompositionTracker, useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { showItself } from "./pageScroll.ts";
import { passageComponents } from "./passageComponents.tsx";
import { useDoc, useSession } from "./session.ts";
import { PlaceLink } from "./TaskLink.tsx";
import { UnderFrame } from "./UnderFrame.tsx";
import { useDocCommentDraft } from "./useDocCommentDraft.ts";

/** About this much shows at first; the rest is one click away, so the text around the line stays in view. */
const LEAD_LENGTH = 900;

const ignore = (): void => undefined;

/** An edit under way: the section's words between what stands before and after them in the Doc. */
interface Edit {
  readonly version: number;
  readonly before: string;
  readonly words: string;
  readonly after: string;
  /** The published text, and the draft this goes on from. */
  readonly published: string;
  readonly draft: DocEditDraft | undefined;
}

/** The section's words in the reader's unsaved draft of the whole Doc, when that draft changes nothing else. */
function wordsIn(draft: DocEditDraft, version: number, before: string, after: string): string | undefined {
  const { baseVersion, content } = draft;
  // Words whose last save got no answer are gone on with on the Doc's own page, which looks first (`docSaver.ts`).
  if (draft.sent !== undefined || baseVersion !== version || content.length < before.length + after.length || !content.startsWith(before) || !content.endsWith(after)) return undefined;
  return content.slice(before.length, content.length - after.length);
}

const says = (words: ReactNode) => <p className="px-3 py-2">{words}</p>;

export function UnderSection({ docRef, section, heading, guard, onClose }: UnderSectionItem & { readonly guard: UnderGuard; onClose(): void }) {
  const { docDrafts, refreshAfterMutation } = useSession();
  const queries = useQueryClient();
  const doc = useDoc(docRef);
  const revision = useSyncExternalStore(docDrafts.subscribe, docDrafts.getRevision);
  const [edit, setEdit] = useState<Edit>();
  const [whole, setWhole] = useState(false);
  // What was read before the reader lost sight of the Doc is not shown any more.
  const hidden = doc.error instanceof ApiError && doc.error.code === "DOC_NOT_FOUND";
  const data = hidden ? undefined : doc.data;
  const content = data?.content;
  const found = useMemo(() => (content === undefined ? undefined : findDocSection(content, section, heading)), [content, section, heading]);
  const href = hashForDoc(docRef, section, heading);
  const draft = useMemo(() => (revision >= 0 ? docDrafts.get(docRef) : undefined), [docDrafts, docRef, revision]);

  const frame = (title: ReactNode, actions: ReactNode, children: ReactNode) => (
    <UnderFrame about={docRef} href={href} title={title} actions={actions} data-under-section={docRef} onClose={onClose}>{children}</UnderFrame>
  );
  if (doc.isPending) return frame("", null, says("Loading…"));
  if (data === undefined || content === undefined || found === undefined) {
    return frame("", null, says(hidden || doc.error === null ? "Not found, or not visible to you." : `${docRef} could not be loaded.`));
  }

  const info = data.doc;
  const title = (
    <>
      {found.landing !== undefined && found.landing.kind !== "lost" && <b className="font-semibold text-ink-950 dark:text-ink-50">{found.landing.heading.text}</b>}{" "}
      <span className="text-ink-500 dark:text-ink-400">{info.title}</span>
    </>
  );
  if (edit !== undefined) {
    return frame(title, null, (
      <SectionEditor
        docRef={docRef}
        edit={edit}
        current={info.version}
        guard={guard}
        onClose={() => setEdit(undefined)}
        onSaved={(version) => {
          // The reader wrote it: it is no news to them on the Doc's own page.
          queries.setQueryData<number>(["savedDocVersion", docRef], (previous) => Math.max(previous ?? 0, version));
          return refreshAfterMutation(queryPrefix("docs"));
        }}
      />
    ));
  }

  const { landing, body } = found;
  const note = sectionLandingNote(landing);
  if (body === undefined) return frame(title, null, says(note));
  const before = content.slice(0, body.from);
  const words = content.slice(body.from, body.to);
  const after = content.slice(body.to);
  const lead = sectionLead(content, found, LEAD_LENGTH);
  const certain = found.landing.kind === "found";
  const unsaved = hasUnsavedDocDraft(draft, info.version, content) && draft.content !== content ? draft : undefined;
  const resumed = unsaved === undefined ? undefined : wordsIn(unsaved, info.version, before, after);
  const start = () => setEdit({ version: info.version, before, words: resumed ?? words, after, published: content, draft });

  return (
    <SectionReader
      docRef={docRef}
      content={content}
      from={body.from}
      text={whole ? words : lead}
      markdown={sectionMarkdown(content, found, whole ? words : lead)}
      headingText={content.slice(found.landing.heading.startOffset, found.landing.heading.endOffset)}
      canComment={certain}
      frame={(actions, children) => frame(
        title,
        <>
          {actions}
          {certain && words !== "" && info.status === "working" && (unsaved === undefined || resumed !== undefined) && (
            <button type="button" className={QUIET_BUTTON} onClick={start}>{resumed === undefined ? "Edit" : "Continue editing"}</button>
          )}
          {info.status !== "working" && <span className="text-xs text-ink-500 dark:text-ink-400">{info.status === "settled" ? "Settled" : "Archived"}</span>}
        </>,
        <>
          {note !== undefined && <p className={`${ALERT} px-3 pt-2`}>{note} Open {docRef} to change it or comment on it.</p>}
          {unsaved !== undefined && resumed === undefined && (
            <p className={`${ALERT} px-3 pt-2`}>You have unsaved changes to {docRef}. <PlaceLink href={href} className={LINK}>Go on there</PlaceLink></p>
          )}
          {children}
        </>,
      )}
      foot={
        <p className="flex flex-wrap items-center gap-x-2 px-3 pb-2 text-xs text-ink-500 dark:text-ink-400">
          {lead.length < words.length && <button type="button" className={`${QUIET_BUTTON} -ml-2`} aria-expanded={whole} onClick={() => setWhole(!whole)}>{whole ? "Show less" : "Show all"}</button>}
          Only you see it here.
        </p>
      }
    />
  );
}

/** The section's words, and a comment on them: on what is selected, or else on the section's heading. */
function SectionReader({ docRef, content, from, text, markdown, headingText, canComment, frame, foot }: {
  readonly docRef: string;
  readonly content: string;
  /** Where `text` starts in the Doc. */
  readonly from: number;
  readonly text: string;
  /** `text`, and after it what its links need from elsewhere in the Doc. */
  readonly markdown: string;
  readonly headingText: string;
  readonly canComment: boolean;
  frame(actions: ReactNode, children: ReactNode): ReactNode;
  readonly foot: ReactNode;
}) {
  const { refreshAfterMutation } = useSession();
  const root = useRef<HTMLDivElement>(null);
  const pressed = useRef<ReturnType<typeof selected>>(undefined);
  const [commenting, setCommenting] = useState(false);
  const [problem, setProblem] = useState<string>();
  const outline = useMemo(() => extractDocOutline(content), [content]);
  const scope = useMemo(() => createDocReadingScope(extractDocOutline(markdown), []), [markdown]);
  // `UnderSection` does not render comments; trigger the batched docs refresh in the background so the composer closes
  // as soon as `POST /comments` succeeds instead of staying open with a disabled submit button during the 50ms batch.
  const state = useDocCommentDraft(docRef, content, () => {
    void refreshAfterMutation(queryPrefix("docs"));
    return Promise.resolve();
  });
  const reading = useMemo(() => ({
    scope, components: passageComponents as Components, onCopySectionLink: ignore, onShowOnly: ignore, onSelectComment: ignore,
  }), [scope]);
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (commenting) field.current?.focus({ preventScroll: true });
  }, [commenting]);
  useEscapeLayer(commenting && !state.busy, () => setCommenting(false), "overlay");

  function selected() {
    const span = root.current && selectedSpan(root.current, window.getSelection(), scope, "data-passage-block");
    return span ? checkQuote(content.slice(from + span.start, from + span.end), content, from + span.start) : undefined;
  }
  // What is written on this section already is gone on with. Only a new selection moves it.
  const kept = hasDocCommentText(state.draft) ? state.draft : undefined;
  const keptHere = kept?.quote !== undefined && state.quote?.ok === true && (kept.quote === headingText || text.includes(kept.quote));
  const comment = () => {
    const picked = pressed.current ?? selected();
    pressed.current = undefined;
    if (picked === undefined && keptHere) return setCommenting(true);
    const check = picked ?? checkQuote(headingText, content);
    const offer = docSelectionOffer(check, state.draft);
    if (offer.kind === "invalid") {
      setProblem(`${check.ok ? "" : check.reason} You can also comment in ${docRef}.`);
      return;
    }
    setProblem(undefined);
    state.update({ quote: offer.quote });
    setCommenting(true);
  };
  const moves = kept !== undefined && !keptHere;

  return frame(
    canComment && !commenting && (
      <button
        type="button"
        className={QUIET_BUTTON}
        title={moves ? `Your unsent comment on ${docRef} moves here` : `On what you select, or on the section. It goes to ${docRef}`}
        // A press may drop the selection before the click arrives.
        onPointerDown={() => { pressed.current = selected(); }}
        onMouseDown={(event) => event.preventDefault()}
        onClick={comment}
      >
        {moves ? "Move comment here" : keptHere ? "Continue comment" : "Comment"}
      </button>
    ),
    <>
      {problem !== undefined && <p role="alert" className={`${ALERT} px-3 pt-2`}>{problem}</p>}
      {commenting && (
        <div className="border-b border-hairline px-3 py-2.5">
          <DocCommentComposer
            docRef={docRef}
            outline={outline}
            state={state}
            variant="popup"
            fieldRef={field}
            header={
              <p className="flex items-center text-xs text-ink-600 dark:text-ink-300">
                <span className="mr-auto">Comment on {docRef}</span>
                <button type="button" aria-label="Close the comment" title="Close. What you wrote is kept." className={ICON_BUTTON_SM} onClick={() => setCommenting(false)}>
                  <Icon name="close" className="size-3.5" />
                </button>
              </p>
            }
            onPosted={() => {
              setCommenting(false);
              toasts.add({ title: `Commented on ${docRef}`, timeout: 2000 });
            }}
          />
        </div>
      )}
      <div ref={root} className="under-section px-3 py-2.5">
        {text === "" ? <p>This section has no text.</p> : <Markdown breaks={false} docReading={reading} text={markdown} />}
      </div>
      {foot}
    </>,
  );
}

function SectionEditor({ docRef, edit, current, guard, onClose, onSaved }: {
  readonly docRef: string;
  readonly edit: Edit;
  /** The version of the Doc now. */
  readonly current: number;
  readonly guard: UnderGuard;
  onClose(): void;
  onSaved(version: number): Promise<void>;
}) {
  const { version, before, after, published, draft } = edit;
  const [words, setWords] = useState(edit.words);
  const [dirty, setDirty] = useState(before + edit.words + after !== published);
  const [confirming, setConfirming] = useState(false);
  /** What the reader was about to do when the panel asked first. */
  const next = useRef<() => void>(undefined);
  const foot = useRef<HTMLDivElement>(null);
  const save = useDocSave({
    docRef, base: version, initial: before + edit.words + after, baseline: published, restored: draft, publish: [], onSaved,
    seen: (text) => text.slice(before.length, text.length - after.length),
    onClose: () => (next.current ?? onClose)(),
  });
  useLayoutEffect(() => {
    guard.current = (then) => {
      if (!save.wouldLose()) return false;
      next.current = then;
      setConfirming(true);
      requestAnimationFrame(() => showItself(foot.current));
      return true;
    };
    return () => { guard.current = undefined; };
  });
  const ime = useCompositionTracker();
  const blocked = save.refusal !== undefined && save.refusal.kind !== "other";
  useEscapeLayer(!dirty && !save.saving, onClose, "overlay");
  return (
    <div className="pt-2.5 pb-2">
      <div className="px-3">
        <textarea
          autoFocus
          aria-label={`Section of ${docRef}`}
          className={`${FIELD} w-full resize-y`}
          rows={Math.min(18, words.split("\n").length + 2)}
          value={words}
          readOnly={save.saving || save.taken}
          onChange={(event) => {
            setWords(event.target.value);
            setDirty(save.change(before + event.target.value + after));
            setConfirming(false);
          }}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onKeyUp={ime.onKeyUp}
          onBlur={ime.onBlur}
          onKeyDown={(event) => {
            if ((!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return;
            event.preventDefault();
            if (!event.repeat && !ime.isComposingKey(event.nativeEvent) && dirty && !confirming && !blocked) save.save();
          }}
        />
      </div>
      {current > version && (
        <p role="status" className="px-3 pt-1.5 text-xs text-ink-600 dark:text-ink-300">{docRef} changed while you were editing. Saving merges your change with that.</p>
      )}
      <div ref={foot} className="scroll-my-3">
        <SaveProblem save={save} />
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 px-3">
          <SaveButton save={save} label={`Save to ${docRef}`} shortcut disabled={!dirty} />
          <CancelButton
            save={save}
            dirty={dirty}
            confirming={confirming}
            onConfirming={(asking) => {
              next.current = undefined;
              setConfirming(asking);
            }}
            onClose={onClose}
          />
          {save.saving && <span className="text-xs text-ink-500">Saving…</span>}
        </div>
      </div>
    </div>
  );
}
