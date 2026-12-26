import { Working } from "@pier/design/bits";

import { hashForDoc } from "../routes.ts";
import { RefStub } from "./RefStub.tsx";
import { useRuns } from "./session.ts";
import { Who } from "./Who.tsx";

/**
 * Above the box to write in, the Docs an agent at work here has changed and said nothing of yet (T-1723). Once it speaks,
 * they are the line under what it said.
 */
export function EditingStrip({ conversationId }: { readonly conversationId: string }) {
  const runs = useRuns().data?.runs.filter((run) => run.conversation?.id === conversationId && run.editing !== undefined) ?? [];
  if (runs.length === 0) return null;
  return (
    <section aria-label="Docs being edited" data-editing-strip className="grid gap-0.5 border-t border-hairline px-4 py-1.5 text-xs text-ink-600 dark:text-ink-300">
      {runs.map((run) => (
        <p key={run.id} className="flex min-w-0 items-start gap-1.5">
          <span className="flex h-4 shrink-0 items-center">
            <Working label={`${run.agent_handle} is editing ${run.editing?.map((doc) => doc.doc_ref).join(", ")}`} />
          </span>
          <Who handle={run.agent_handle} className="shrink-0 font-medium text-ink-800 dark:text-ink-100" />
          <span className="shrink-0">Editing</span>
          <span className="flex min-w-0 flex-wrap gap-x-2 gap-y-1">
            {run.editing?.map((doc) => (
              <RefStub key={doc.doc_ref} text={doc.doc_ref} href={hashForDoc(doc.doc_ref)} title={doc.title} />
            ))}
          </span>
        </p>
      ))}
    </section>
  );
}
