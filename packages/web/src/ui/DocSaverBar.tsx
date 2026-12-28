import { useState, useSyncExternalStore } from "react";

import type { DocConflictResolution, DocDto } from "@pier/shared/protocol";
import { ALERT, ALERT_TEXT, LINK, LINK_BUTTON, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON } from "@pier/design/bits";

import { choicesFor, resolutionsFor, withChoices } from "../docs/docPage.ts";
import type { NewDoc } from "../docs/newDoc.ts";
import type { DocSaver, SaverProblem, SaverView } from "../docs/docSaver.ts";
import { DOCS_HASH } from "../routes.ts";
import { Conflicts } from "./docSave.tsx";
import { useDocNamer } from "./DocTitle.tsx";
import { useSession } from "./session.ts";
import { useDocMessages } from "./useDocMessages.ts";
import { copyWords, useGuideOf } from "./useDocSaver.ts";

const NOTE = "flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2";

/** Whether every word is stored, also of its name, beside that. Nothing before the first change of the text. */
export function DocSaveState({ view, info, fresh }: { readonly view: SaverView | undefined; readonly info: DocDto; readonly fresh: NewDoc | undefined }) {
  const { offline } = useSession();
  const namer = useDocNamer(info, fresh);
  const name = useSyncExternalStore(namer.subscribe, namer.view);
  if (view === undefined || (!view.unsaved && !view.saved)) return null;
  const unsaved = view.unsaved || name.unsaved;
  const stopped = (view.unsaved && (view.problem !== undefined || view.late)) || name.problem !== undefined || (unsaved && offline);
  return (
    <span
      data-save-state={stopped ? "stopped" : unsaved ? "saving" : "saved"}
      role={stopped ? "status" : undefined}
      className={`text-xs whitespace-nowrap ${stopped ? ALERT_TEXT : "text-ink-500 dark:text-ink-400"}`}
    >
      {stopped ? (offline ? "Not saved. Offline" : "Not saved") : unsaved ? "Saving…" : "Saved"}
    </span>
  );
}

/** What keeps the words from being saved, and what the writer can do about it. Nothing while all goes well. */
export function DocSaverBar({ docRef, saver, view }: { readonly docRef: string; readonly saver: DocSaver; readonly view: SaverView }) {
  const { problem, unsaved, kept, theirs } = view;
  if (problem !== undefined) return <Problem key={problem.kind} docRef={docRef} saver={saver} problem={problem} kept={kept} />;
  return (
    <>
      {theirs && (
        <p role="status" className={`${NOTE} text-sm text-ink-700 dark:text-ink-200`}>
          <span className="min-w-0">Others changed {docRef}. That shows once the cursor is in another block{unsaved ? ", and then your words are saved" : ""}.</span>
          <button type="button" className={LINK_BUTTON} onMouseDown={(event) => event.preventDefault()} onClick={saver.bringIn}>Show it now</button>
        </p>
      )}
      {!kept && <NotKept />}
    </>
  );
}

const NotKept = () => <p role="alert" className={`${ALERT} px-4 py-2`}>This browser cannot keep your words either. Leave this page open until they are saved.</p>;

const act = (label: string, run: () => void, disabled = false) => <button type="button" className={PRIMARY_BUTTON} disabled={disabled} onClick={run}>{label}</button>;

function Problem({ docRef, saver, problem, kept }: { readonly docRef: string; readonly saver: DocSaver; readonly problem: SaverProblem; readonly kept: boolean }) {
  // Kept with the conflict each answers: the writer goes on, and there may be others in its place then.
  const [made, setMade] = useState<readonly DocConflictResolution[]>([]);
  const copy = saver.words().trim() !== "" && <button type="button" className={OUTLINE_BUTTON} onClick={() => copyWords(saver.words())}>Copy this text</button>;
  if (problem.kind === "conflict" || (problem.kind === "unsure" && problem.conflicts.length > 0)) {
    const { conflicts } = problem;
    const said = (places: string): string => problem.kind === "conflict"
      ? `Your last words are not saved yet: others changed ${places} you changed too.`
      : `Pier did not answer the last save, so it may still arrive, and ${docRef} has changed since. What you wrote differs from it in ${places}.`;
    const chosen = choicesFor(conflicts, made);
    return (
      <>
        <Conflicts said={said} docRef={docRef} conflicts={conflicts} choices={chosen} choose={(at, choice) => setMade(withChoices(made, resolutionsFor(conflicts, conflicts.map((_, index) => (index === at ? choice : undefined)))))} />
        {!kept && <NotKept />}
        <div className={NOTE}>{act("Save with these choices", () => saver.choose(resolutionsFor(conflicts, chosen)), chosen.includes(undefined))}{copy}</div>
      </>
    );
  }
  return (
    <div data-doc-unsaved={problem.kind} className={NOTE}>
      <div role="alert" className={`${ALERT} min-w-0 flex-1 basis-72`}>
        {problem.kind === "settled" ? <SettledBy docRef={docRef} />
          : problem.kind === "refused" ? <p>{problem.message}</p>
          : problem.kind === "guide" ? <Guide docRef={docRef} />
          : problem.kind === "unmade" ? <p>Pier did not answer, so this Doc may be there already. Look for it in <a href={DOCS_HASH} className={LINK}>Docs</a> before you make it again.</p>
          : problem.kind === "nowhere" ? <p>This browser had no room to keep who can see this Doc. Choose that above its name, and it is made.</p>
          : problem.kind === "taken" ? <p>Your draft of {docRef || "this Doc"} changed in another window. What you wrote here since is not saved. Copy it before you close this.</p>
          : <p>Pier did not answer the last save, so it may still arrive. If you save now and it does, a paragraph can be there twice.</p>}
        {!kept && problem.kind !== "taken" && <NotKept />}
      </div>
      {problem.kind === "settled" ? act("Reopen and go on", saver.goOn)
        : problem.kind === "refused" ? act("Try again", saver.goOn)
        : problem.kind === "unsure" ? act("Save now", saver.goOn)
        : problem.kind === "unmade" ? act("Make it again", saver.goOn)
        : problem.kind === "guide" ? act("Save", saver.goOn)
        : null}
      {copy}
      {(problem.kind === "unsure" || problem.kind === "taken" || problem.kind === "guide" || problem.kind === "unmade") && <button type="button" className={QUIET_BUTTON} onClick={saver.discard}>Drop my words</button>}
    </div>
  );
}

function SettledBy({ docRef }: { readonly docRef: string }) {
  const { held } = useDocMessages(docRef, true);
  const who = held?.messages.findLast(({ kind, content }) => kind === "event" && content.startsWith(`Settled ${docRef} `))?.sender_handle;
  return <p>{who === undefined ? `${docRef} is settled.` : `${who} settled ${docRef}.`} Your last words are not saved.</p>;
}

function Guide({ docRef }: { readonly docRef: string }) {
  const of = useGuideOf(docRef) ?? [];
  return <p>{docRef} is the guide{of.length === 0 ? "" : ` of ${of.join(", ")}`} now: agents see your changes once you save.</p>;
}
