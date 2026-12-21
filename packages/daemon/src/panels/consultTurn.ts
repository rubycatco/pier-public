/**
 * One `pier consult` question to one advisor (`panel:start` of kind `consult`, T-1386): puts it to the advisor's open
 * session when `consultSessions.ts` says it may be continued, else opens a new one, and answers with the plain text,
 * what this question alone spent, and the session's turn.
 */

import { PANEL_LIMITS, type PanelAnswerFrame, type PanelStartFrame, type RunLogEntry } from "@pier/shared/protocol";

import type { SignInGate } from "../runtime/loginGate.ts";
import type { IsolatedPanelAnswer, RuntimeDriver } from "../runtime/runtimeSession.ts";
import type { ConsultSessions } from "./consultSessions.ts";

export interface ConsultTurnContext {
  readonly driver: RuntimeDriver;
  readonly sessions: ConsultSessions;
  readonly gate: SignInGate | undefined;
  /** The environment changes every runtime process of the session gets, but its own `PIER_RUN_ID`. */
  readonly env: Readonly<Record<string, string | null>>;
  readonly signal: AbortSignal;
  readonly onLog?: ((entry: RunLogEntry) => void) | undefined;
  readonly onActivity: (summary: string | null, lastEventAt: number) => void;
}

/** Cuts `text` to `limit` characters without splitting a surrogate pair. */
function clipAnswer(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}\n\n[Answer cut at ${limit} characters.]`;
}

export type ConsultResult = { readonly answer: IsolatedPanelAnswer } & Pick<PanelAnswerFrame, "session_turn" | "session_note" | "account_switched">;

/** Never throws: a failure to open or to answer comes back as `answer.ok === false`. */
export async function answerConsult(frame: PanelStartFrame & { readonly consult: NonNullable<PanelStartFrame["consult"]> }, context: ConsultTurnContext): Promise<ConsultResult> {
  const { driver, sessions, gate } = context;
  const startedAt = Date.now();
  const timeoutMs = Math.min(frame.timeout_ms, PANEL_LIMITS.consultTimeoutMs + 30_000);
  const openSession = driver.openIsolatedSession;
  if (openSession === undefined) {
    return {
      answer: {
        ok: false,
        outcome: "unsupported",
        reason: `The ${frame.runtime} driver on this machine cannot keep an isolated session for consult.`,
        usage: null,
        usageByModel: [],
      },
    };
  }

  const taken = await sessions.take(frame.consult.session_key, frame.consult.continue_from, gate?.generation());
  const held = taken.session;
  const note = taken.kind === "new" ? (taken.note ?? frame.consult.new_reason) : undefined;
  try {
    if (taken.kind === "new") {
      const opening = await openSession(
        {
          directory: held.directory,
          env: { ...context.env, PIER_RUN_ID: held.id },
          systemPrompt: frame.system_prompt,
          ...(frame.model === undefined ? {} : { model: frame.model }),
          ...(frame.effort === undefined ? {} : { effort: frame.effort }),
          ...(gate === undefined
            ? {}
            : {
                openInLogin: async <T>(work: () => Promise<T>): Promise<T> => {
                  const opened = await gate.open(() => {
                    held.generation = gate.generation();
                    return work();
                  });
                  held.generation = opened.generation;
                  return opened.value;
                },
              }),
        },
        { timeoutMs, signal: context.signal },
      );
      if (!opening.ok) {
        await sessions.drop(held, "it did not open");
        return { answer: opening, ...(note === undefined ? {} : { session_note: note }) };
      }
      held.session = opening.session;
    }
    const answer = await held.session!.turn({
      prompt: frame.prompt,
      timeoutMs: Math.max(1, timeoutMs - (Date.now() - startedAt)),
      signal: context.signal,
      ...(context.onLog === undefined ? {} : { onLog: context.onLog }),
      onActivity: context.onActivity,
    });
    // A session opened under an earlier sign-in is still on the account it was opened with (`loginGate.ts`).
    const switched = gate !== undefined && held.generation !== undefined && held.generation !== gate.generation();
    const marks = { ...(note === undefined ? {} : { session_note: note }), ...(switched ? { account_switched: true } : {}) };
    if (!answer.ok) {
      await sessions.drop(held, "its last turn did not complete");
      return { answer, ...marks };
    }
    const turn = held.turns + 1;
    await sessions.keep(held, frame.panel_run_id, gate?.generation());
    return {
      answer: { ...answer, output: clipAnswer(answer.output, PANEL_LIMITS.consultAnswerLength) },
      session_turn: turn,
      ...marks,
    };
  } catch (error) {
    await sessions.drop(held, "it failed");
    return {
      answer: {
        ok: false,
        outcome: context.signal.aborted ? "aborted" : "failed",
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 2_000),
        usage: null,
        usageByModel: [],
      },
    };
  }
}
