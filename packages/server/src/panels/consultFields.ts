/** A consult answer's own fields on `PanelModelRunDto` (T-1386), read the same way wherever a consult is shown. */

import type { ConsultSubjectDto, PanelModelRunDto } from "@pier/shared/protocol";

/** The fields of a consult answer on `PanelModelRunDto`: the advisor as asked, its session, and what it spent. */
export function consultRunFields(
  subject: ConsultSubjectDto,
  run: {
    readonly ordinal: number;
    readonly session: PanelModelRunDto["session"];
    readonly inputTokens: number | null;
    readonly inputNewTokens: number | null;
    readonly cacheReadTokens: number | null;
    readonly cacheWriteTokens: number | null;
    readonly outputTokens: number | null;
  },
): Pick<PanelModelRunDto, "advisor" | "effort" | "session" | "tokens"> {
  const advisor = subject.advisors[run.ordinal];
  const input =
    run.inputTokens ?? (run.inputNewTokens === null ? null : run.inputNewTokens + (run.cacheReadTokens ?? 0) + (run.cacheWriteTokens ?? 0));
  return {
    ...(advisor === undefined ? {} : { advisor: advisor.name, effort: advisor.effort }),
    session: run.session ?? null,
    tokens: run.outputTokens === null && input === null ? null : { input, cache_read: run.cacheReadTokens, output: run.outputTokens },
  };
}
