import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LivePanelRunDto, RunActivityUpdate, RunDto, RunsResponse } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import { withRunActivity } from "./runActivityUpdates.ts";
import { createLiveSyncController, LIVE_SYNC_BATCH_MS } from "./useLiveSync.ts";

const at = (second: number): string => new Date(Date.UTC(2026, 11, 23, 16, 0, second)).toISOString();

/** A Run at work that said `summary` at `second`; with neither, one whose turn has just begun. */
const run = (id: string, summary: string | null = null, second?: number, fields: Partial<RunDto> = {}): RunDto =>
  ({
    id, agent_handle: id, status: "running", conversation: { id: `room-${id}`, kind: "task", name: null, target: "T-1" },
    activity: summary, last_activity_at: second === undefined ? null : at(second), ...fields,
  }) as unknown as RunDto;

const doing = (run_id: string, summary: string | null, second: number): RunActivityUpdate => ({ run_id, summary, last_activity_at: at(second) });

const shown = (data: RunsResponse | undefined) => data?.runs.map((each) => [each.id, each.activity, each.last_activity_at]);

describe("what a Run is doing now", () => {
  it("is written over its own row, a panel's too, and nothing else is touched", () => {
    const panel = { id: "p", conversation: { id: "room" }, activity: null, last_activity_at: null } as unknown as LivePanelRunDto;
    const data = { runs: [run("a", "Thinking…", 1), run("b")], limits: [], queued: [], panels: [panel] } as unknown as RunsResponse;

    const next = withRunActivity(data, [doing("a", "Running pnpm test", 2), doing("p", "Reading a.ts", 3)]);

    expect(shown(next)).toEqual([["a", "Running pnpm test", at(2)], ["b", null, null]]);
    expect(next?.panels).toEqual([{ ...panel, activity: "Reading a.ts", last_activity_at: at(3) }]);
    expect(next?.runs[1]).toBe(data.runs[1]);
  });

  it.each([
    ["older than what is shown", run("a", "Thinking…", 5), doing("a", "Old step", 4)],
    ["shown already", run("a", "Thinking…", 5), doing("a", "Thinking…", 5)],
    ["of a Run at rest", run("a", null, undefined, { status: "idle" }), doing("a", "Late step", 9)],
    ["of a Run whose conversation is hidden", run("a", null, undefined, { conversation: null }), doing("a", "Secret step", 9)],
    ["of a Run the page does not know", run("a", "Thinking…", 5), doing("z", "Thinking…", 9)],
  ])("is left out when it is %s", (_case, row, update) => {
    expect(withRunActivity({ runs: [row] } as unknown as RunsResponse, [update])).toBeUndefined();
  });
});

describe("events of what Runs are doing", () => {
  const stops: (() => void)[] = [];
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.useRealTimers();
  });

  /** A page that shows the live Runs. Each read is answered by hand, with `answer`. */
  function page(first: RunDto[]) {
    const queries = new QueryClient();
    const reads: { answer(runs: RunDto[]): Promise<void> }[] = [];
    const observer = new QueryObserver<RunsResponse>(queries, {
      queryKey: ["runs"],
      initialData: { runs: first } as unknown as RunsResponse,
      staleTime: Infinity,
      queryFn: () =>
        new Promise((resolve) => {
          reads.push({
            async answer(runs) {
              resolve({ runs } as unknown as RunsResponse);
              await vi.advanceTimersByTimeAsync(0);
            },
          });
        }),
    });
    const sync = createLiveSyncController({ api: {} as Api, queries, onUnauthenticated: () => undefined });
    stops.push(observer.subscribe(() => undefined), () => sync.dispose());
    return {
      queries, reads, sync,
      seen: () => shown(queries.getQueryData<RunsResponse>(["runs"])),
      tell: (activity?: RunActivityUpdate) => sync.apply({ type: "run:status", ...(activity === undefined ? {} : { activity }) }),
      batch: () => vi.advanceTimersByTimeAsync(LIVE_SYNC_BATCH_MS),
    };
  }

  it("are shown at once, however many, and nothing is read again for them", async () => {
    const { queries, reads, seen, tell } = page([run("a", "Thinking…", 1), run("b", "Thinking…", 1)]);
    const others = [["conversation-usage", "c", "summary"], ["manage", "runners"], ["runs", "agent", "a"]];
    for (const key of others) queries.setQueryData(key, "held");
    const readAt = queries.getQueryState(["runs"])?.dataUpdatedAt;
    await vi.advanceTimersByTimeAsync(1_000);

    for (let second = 2; second < 30; second += 1) tell(doing(second % 2 === 0 ? "a" : "b", `Step ${second}`, second));
    expect(seen()).toEqual([["a", "Step 28", at(28)], ["b", "Step 29", at(29)]]);

    await vi.advanceTimersByTimeAsync(10 * LIVE_SYNC_BATCH_MS);
    expect(reads).toHaveLength(0);
    expect(others.map((key) => queries.getQueryState(key)?.isInvalidated)).toEqual([false, false, false]);
    // The list is as old as it was, and one marked stale stays so.
    expect(queries.getQueryState(["runs"])?.dataUpdatedAt).toBe(readAt);
    await queries.invalidateQueries({ queryKey: ["runs"], exact: true, refetchType: "none" });
    tell(doing("a", "Step 30", 30));
    expect([seen()?.[0], queries.getQueryState(["runs"])?.isInvalidated]).toEqual([["a", "Step 30", at(30)], true]);
  });

  it("leave a change of the Runs in the same batch its read, and are not undone by the answer to an earlier one", async () => {
    const { reads, seen, tell, batch } = page([run("a", "Thinking…", 1), run("b", "Thinking…", 1)]);
    tell();
    await batch();
    expect(reads).toHaveLength(1);

    tell();
    tell(doing("a", "Running pnpm test", 5));
    tell(doing("b", "Editing b.ts", 6));
    await batch();
    // The first read was answered from before all three.
    await reads[0]?.answer([run("a", "Thinking…", 1), run("b", "Thinking…", 1)]);
    expect(seen()).toEqual([["a", "Running pnpm test", at(5)], ["b", "Editing b.ts", at(6)]]);
    expect(reads).toHaveLength(2);
    await reads[1]?.answer([run("a", "Running pnpm test", 5), run("b", "Editing b.ts", 6), run("c")]);
    expect(seen()).toEqual([["a", "Running pnpm test", at(5)], ["b", "Editing b.ts", at(6)], ["c", null, null]]);
  });

  it("do not carry a turn that ended into the Run's next one", async () => {
    const { reads, seen, tell, batch } = page([run("a", "Thinking…", 1)]);
    tell();
    await batch();
    tell(doing("a", "Last step of the old turn", 5));
    // The turn ends and the next begins, all while the first read is on its way, which is answered from after that.
    tell();
    tell();
    await reads[0]?.answer([run("a")]);
    await batch();
    expect(seen()).toEqual([["a", null, null]]);
    await reads[1]?.answer([run("a")]);
    expect(seen()).toEqual([["a", null, null]]);
  });
});
