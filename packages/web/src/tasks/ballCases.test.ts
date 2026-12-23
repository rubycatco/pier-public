/**
 * The cases Pier's check-in is tested against too (shared `ballCases.ts`, T-1028): at the same moment, from the same
 * facts, the card, the desk and By work all say the same whose move it is.
 */

import { describe, expect, it } from "vitest";

import type { ConversationBackgroundDto, RunDto, TaskDto, WakeDto } from "@pier/shared/protocol";

// For tests only, so not through the protocol's entry; the server's side is in tasks/checkIn.realPg.test.ts.
import { BALL_CASES, type BallCase } from "../../../shared/src/protocol/ballCases.ts";
import { ballOf } from "./ball.ts";
import { arrangeBoard } from "./board.ts";
import { allCards, byWork } from "./byWork.ts";
import { arrangeDesk } from "./desk.ts";

const TURN_ENDED = Date.parse("2026-12-17T08:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

const taskOf = (one: BallCase): TaskDto => ({
  id: "task-1",
  ref: "T-1",
  title: "Ship the loader",
  status: one.waitsOnPerson ? "waiting" : (one.status ?? "in_progress"),
  waiting_on: one.waitsOnPerson ? "answer" : null,
  waiting_note: one.waitsOnPerson ? "Proceed?" : null,
  waiting_for: one.waitsOnPerson ? "bob" : null,
  waiting_for_kind: one.waitsOnPerson ? "human" : null,
  waiting_event_id: null,
  waiting_since: one.waitsOnPerson ? iso(TURN_ENDED) : null,
  decisions: [],
  assignee: "ada",
  created_by: "alice",
  home: null,
  workroom_conversation_id: "room-1",
  origin_message_id: null,
  labels: { outcome: "D-1" },
  result: null,
  depends_on: one.heldUp ? [{ ref: "T-2", title: "Write the spec", status: "in_progress" }] : [],
  blocked: one.heldUp === true,
  workspaces: [],
  watched_prs: one.openPr ? [{ pr: "example/app#48", last_event_at: iso(TURN_ENDED - 5 * 60_000) }] : [],
  queued_wake: null,
  quiet_since: one.quietFor === null || one.atWork ? null : iso(TURN_ENDED),
  created_at: iso(TURN_ENDED - 86_400_000),
  updated_at: iso(TURN_ENDED - 86_400_000),
});

const wake = (agent: string, dueAt: number): WakeDto => ({
  number: 1,
  agent_handle: agent,
  conversation: { id: "room-1", kind: "task", name: null, target: "T-1" },
  due_at: iso(dueAt),
  reason: "look",
  created_at: iso(TURN_ENDED),
  every: null,
});

const running = (awaited: boolean): ConversationBackgroundDto => ({
  id: "check.1",
  name: "check",
  agent_handle: "ada",
  runner_name: "mini",
  conversation_id: "room-1",
  started_at: iso(TURN_ENDED - 60_000),
  end: null,
  online: true,
  awaited,
});

const atWork: RunDto = {
  id: "run-1",
  agent_handle: "ada",
  runner_id: "runner-mini",
  runner_name: "mini",
  runtime: "claude",
  for_task: true,
  status: "running",
  conversation: { id: "room-1", kind: "task", name: null, target: "T-1" },
  started_at: iso(TURN_ENDED - 60_000),
  side_question: { available: true },
};

describe("every place reads a Task's ball the same way as the cases Pier's check-in is tested against", () => {
  for (const one of BALL_CASES) {
    it(`${one.name}: ${one.ball} (${one.on})`, () => {
      const now = TURN_ENDED + (one.quietFor ?? 2 * 60 * 60_000);
      const wakes = [...(one.ownWake ? [wake("ada", now + 7 * 86_400_000)] : []), ...(one.othersWake ? [wake("bob", now + 60 * 60_000)] : [])];
      const columns = arrangeBoard({
        open: [taskOf(one)],
        closed: [],
        inbox: [],
        runs: one.atWork ? [atWork] : [],
        queued: [],
        wakes,
        background: one.background === undefined ? [] : [running(one.background === "wakes")],
        agents: new Set(["ada", "bob"]),
        viewerKind: "human",
        tasksFresh: true,
        me: "alice",
        now,
      });
      const [card] = allCards(columns);
      expect(card?.ball).toMatchObject({ state: one.ball, on: one.on });

      const desk = arrangeDesk(columns, (each) => ballOf(each, { now, zone: "UTC" }));
      expect(desk.nobody.length).toBe(one.ball === "nobody" ? 1 : 0);
      // To do stays folded under the desk, its lines told the same way when pulled out.
      const folded = columns.filter(({ id }) => id === "todo").flatMap(({ cards }) => cards.map((each) => ({ ball: ballOf(each, { now, zone: "UTC" }) })));
      expect([...desk.nobody, ...desk.work, ...desk.backLater, ...folded].map(({ ball }) => ball.state)).toEqual([one.ball]);

      const [row] = byWork(allCards(columns), { now, zone: "UTC" }).rows;
      expect(row?.ball).toBe(one.ball === "working" ? "running" : one.ball);
    });
  }
});
