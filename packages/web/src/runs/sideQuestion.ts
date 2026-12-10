/**
 * Side questions from the page (T-31): a person asks a live Run's agent something, and its machine answers from
 * a throwaway copy of the agent's conversation (T-28). Asking costs the machine's owner, so the question is sent
 * once and never again on its own; the answer is waited for with `GET /api/side-questions/:id?wait=…` until it
 * is no longer pending. What was asked, and how it ended, stays in memory for as long as the page is open: the
 * Runs page drops a Run's row when it ends, and the answer can still be read under the agent's details.
 */

import { SIDE_QUESTION_MAX_WAIT_SECONDS, type RunDto, type SideQuestionAvailability, type SideQuestionDto, type TaskDto } from "@pier/shared/protocol";

/** How the way to ask shows for one Run. */
export type AskEntry =
  /** The caller may never ask this Run (only its machine's owner and the workspace's owners and admins may). */
  | { readonly kind: "hidden" }
  | { readonly kind: "ready" }
  | { readonly kind: "unavailable"; readonly reason: string };

/** What the server said about asking the Run; unknown, such as before the Runs are loaded, offers nothing. */
export function askEntry(availability: SideQuestionAvailability | undefined): AskEntry {
  if (availability === undefined) return { kind: "hidden" };
  if (availability.available) return { kind: "ready" };
  return availability.allowed ? { kind: "unavailable", reason: availability.reason } : { kind: "hidden" };
}

/** Said before each question, where it is asked. */
export const ASK_COST_NOTE =
  "Each question is paid from the account of the machine's owner, and the first one can cost nearly as many tokens as the agent's whole context.";

/**
 * The live Run to ask about a Task: one in its workroom, the assignee's first, then one at work. Idle Runs count:
 * a Run between turns can still be asked.
 */
export function liveRunForTask(task: Pick<TaskDto, "workroom_conversation_id" | "assignee">, runs: readonly RunDto[]): RunDto | undefined {
  const inWorkroom = runs.filter((run) => run.conversation !== null && run.conversation.id === task.workroom_conversation_id);
  const rank = (run: RunDto): number => (run.agent_handle === task.assignee ? 0 : 2) + (run.status === "idle" ? 1 : 0);
  return inWorkroom.toSorted((a, b) => rank(a) - rank(b))[0];
}

/** One question asked from this page, and how it stands. */
export interface Asked {
  readonly runId: string;
  readonly question: string;
  /**
   * `sending`: the question is on its way. `waiting`: the machine has it. `ended`: `dto` says how it ended.
   * `refused`: the server did not take it, or could no longer say how it stands; `problem` says why.
   */
  readonly state: "sending" | "waiting" | "ended" | "refused";
  readonly dto?: SideQuestionDto | undefined;
  readonly problem?: string | undefined;
}

interface SideQuestionApi {
  askSideQuestion(runId: string, question: string): Promise<SideQuestionDto>;
  sideQuestion(id: string, waitSeconds: number): Promise<SideQuestionDto>;
}

/** Failures reading how a question stands that are worth trying again: no answer at all, or the server's own fault. */
const isPassing = (failure: unknown): boolean => {
  const status = (failure as { status?: unknown } | null)?.status;
  return typeof status !== "number" || status === 0 || status >= 500;
};

/**
 * The questions asked from this page, by Run, each kept until another is asked of the same Run. Fits
 * `useSyncExternalStore`: `get` returns the same object until that Run's question changes.
 */
export class SideQuestionStore {
  readonly #api: SideQuestionApi;
  readonly #messageOf: (failure: unknown) => string;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #asked = new Map<string, Asked>();
  readonly #drafts = new Map<string, string>();
  readonly #listeners = new Set<() => void>();

  constructor(
    api: SideQuestionApi,
    messageOf: (failure: unknown) => string,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.#api = api;
    this.#messageOf = messageOf;
    this.#sleep = sleep;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  get(runId: string): Asked | undefined {
    return this.#asked.get(runId);
  }

  /** Unsent question text written for `runId` on this page, preserved across collapsing or reopening `Ask`. */
  draft(runId: string): string {
    return this.#drafts.get(runId) ?? "";
  }

  writeDraft(runId: string, text: string): void {
    const previous = this.draft(runId);
    if (previous === text) return;
    if (text === "") {
      this.#drafts.delete(runId);
    } else {
      this.#drafts.set(runId, text);
    }
    this.#notify();
  }

  /** True while the Run's question is on its way or being answered: another would be refused, and paid for nothing. */
  busy(runId: string): boolean {
    const state = this.#asked.get(runId)?.state;
    return state === "sending" || state === "waiting";
  }

  /** Sends the question once, then waits for its answer. Resolves when it has ended or been refused. */
  async ask(runId: string, question: string): Promise<void> {
    if (this.busy(runId)) return;
    this.#drafts.delete(runId);
    this.#set({ runId, question, state: "sending" });
    let dto: SideQuestionDto;
    try {
      dto = await this.#api.askSideQuestion(runId, question);
    } catch (failure) {
      // Never sent again on its own: it may have reached the machine, and each one is paid for.
      this.#set({ runId, question, state: "refused", problem: this.#messageOf(failure) });
      return;
    }
    let misses = 0;
    while (dto.status === "pending") {
      this.#set({ runId, question, state: "waiting", dto });
      try {
        dto = await this.#api.sideQuestion(dto.id, SIDE_QUESTION_MAX_WAIT_SECONDS);
        misses = 0;
      } catch (failure) {
        misses += 1;
        if (!isPassing(failure) || misses >= 5) {
          this.#set({ runId, question, state: "refused", dto, problem: this.#messageOf(failure) });
          return;
        }
        await this.#sleep(2_000 * misses);
      }
    }
    this.#set({ runId, question, state: "ended", dto });
  }

  #set(asked: Asked): void {
    this.#asked.set(asked.runId, asked);
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}

/** What to show for a question asked from this page. */
export type AskedView =
  | { readonly kind: "waiting"; readonly text: string }
  | { readonly kind: "answer"; readonly answer: string; readonly note?: string | undefined }
  | { readonly kind: "problem"; readonly text: string };

export function askedView(asked: Asked, handle: string): AskedView {
  const dto = asked.dto;
  if (asked.state === "sending") return { kind: "waiting", text: "Sending the question…" };
  if (asked.state === "refused") return { kind: "problem", text: asked.problem ?? "The question was not answered." };
  if (asked.state === "waiting" || dto === undefined) return { kind: "waiting", text: `@${handle} is answering from a copy of its conversation. It can take a minute or two.` };
  if (dto.status === "answered" && dto.answer !== undefined) {
    return { kind: "answer", answer: dto.answer, note: dto.truncated === true ? "The answer was longer than this and was cut here." : undefined };
  }
  return { kind: "problem", text: dto.reason ?? "There is no answer." };
}
