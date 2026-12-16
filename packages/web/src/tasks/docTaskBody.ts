/**
 * The request for a New Task made from a Doc (docTaskSource.ts says where the dialog starts). Kept apart from it so the
 * New Task dialog, which any page may open, does not load the Doc outline code with it (tests/webBundleBudget.test.ts).
 */
import { OUTCOME_LABEL, type CreateTaskBody } from "@pier/shared/protocol";

export interface DocTaskSource {
  /** `D-12`. */
  readonly doc: string;
  /** The Doc's Home, as the dialog's Home starts. */
  readonly home: string | null;
  /** Only the Doc's Home will do: it is a private channel or a direct conversation (server's tasks/fromDoc.ts). */
  readonly homeFixed: boolean;
  readonly title: string;
  /** What the brief starts with. */
  readonly brief: string;
  /** The passage, when one was selected. */
  readonly quote?: string | undefined;
  /** ` (T-n)` can go onto the passage's line: the box is offered, and ticked to start with. */
  readonly canAppend: boolean;
}

export interface DocTaskDraft {
  readonly title: string;
  readonly assignee: string | null;
  readonly home: string | null;
  readonly brief: string;
  /** The `outcome=D-n` pill is still there. */
  readonly outcome: boolean;
  /** The box to append ` (T-n)` is ticked (and offered). */
  readonly append: boolean;
}

/**
 * The request for a Task from the Doc, or undefined while the title is blank. The Home goes as chosen, `null` for
 * everyone included, and a taken-off pill as `outcome: null`: left out, the server would give the Doc's.
 */
export function buildDocTaskBody(source: DocTaskSource, draft: DocTaskDraft): CreateTaskBody | undefined {
  const title = draft.title.trim();
  if (title === "") return undefined;
  const brief = draft.brief.trim();
  return {
    title,
    ...(draft.assignee === null ? {} : { assignee: draft.assignee }),
    home: source.homeFixed ? source.home : draft.home,
    from_doc: { doc: source.doc, ...(draft.append && source.canAppend && source.quote !== undefined ? { quote: source.quote } : {}) },
    ...(draft.outcome ? {} : { labels: { [OUTCOME_LABEL]: null } }),
    ...(brief === "" ? {} : { brief }),
  };
}
