/**
 * The cases every reading of whose move a Task is, and Pier's check-in, are tested against (T-1028): for each, what
 * every page says (`ballPlace` through the web's cards, desk, By work and activity rows) and, on its own, what
 * the server's check-in pass writes at the same moment (tasks/checkIn.realPg.test.ts). For tests only: it is not
 * exported from the protocol's entry.
 *
 * Each is an agent's Task, its agent's last turn there having ended `quietFor` ago with everything there given to it.
 */

import type { BallOn, BallState } from "./ball.ts";
import { CHECK_IN_AFTER_MS, CHECK_IN_LOOK_EVERY_MS } from "./vocabulary.ts";

export interface BallCase {
  readonly name: string;
  /** How long ago its agent's last turn ended, in ms; null when its Run was stopped in the middle of a turn. */
  readonly quietFor: number | null;
  /** `in_progress` unless said. */
  readonly status?: "todo" | "in_progress" | undefined;
  /** Its agent's Run is at work there now. */
  readonly atWork?: true | undefined;
  /** Its agent set a wake there, a week ahead. */
  readonly ownWake?: true | undefined;
  /** Another agent set a wake there, an hour ahead. */
  readonly othersWake?: true | undefined;
  /** A process its agent started there runs: with `pier bg --wake`, so that its end brings the agent back, or without. */
  readonly background?: "wakes" | "silent" | undefined;
  /** A pull request of it is watched and open. */
  readonly openPr?: true | undefined;
  /** It needs another Task first, not done. */
  readonly heldUp?: true | undefined;
  /** It waits for a person's answer (not the reader's). */
  readonly waitsOnPerson?: true | undefined;
  /** What every page says. */
  readonly ball: BallState;
  readonly on: BallOn;
  /** What Pier's check-in pass writes then: a check-in that wakes its agent, or nothing. */
  readonly server: "check_in" | "nothing";
}

const HOUR = 60 * 60_000;

export const BALL_CASES: readonly BallCase[] = [
  // T-1021 (#535): the server may check in from 30 minutes on; a page waits one of its passes more before it says
  // nobody is on it. Past that, nobody is on it whether or not the check-in was written yet.
  { name: "quiet a moment short of the check-in", quietFor: CHECK_IN_AFTER_MS - 1, ball: "waiting", on: "check_in", server: "nothing" },
  { name: "quiet exactly as long as a check-in waits", quietFor: CHECK_IN_AFTER_MS, ball: "waiting", on: "check_in", server: "check_in" },
  { name: "quiet a moment short of a pass after that", quietFor: CHECK_IN_AFTER_MS + CHECK_IN_LOOK_EVERY_MS - 1, ball: "waiting", on: "check_in", server: "check_in" },
  { name: "quiet a pass after the check-in was due", quietFor: CHECK_IN_AFTER_MS + CHECK_IN_LOOK_EVERY_MS, ball: "nobody", on: "nobody", server: "check_in" },
  // A pull request's results wake its agent, but only when they come: Pier checks in all the same.
  { name: "quiet for two hours with a pull request open", quietFor: 2 * HOUR, openPr: true, ball: "waiting", on: "pr", server: "check_in" },
  { name: "quiet for two hours, its agent due back in a week", quietFor: 2 * HOUR, ownWake: true, ball: "waiting", on: "time", server: "nothing" },
  // Someone comes back to it, but not the one who has it.
  { name: "quiet for two hours, another agent due back", quietFor: 2 * HOUR, othersWake: true, ball: "waiting", on: "time", server: "check_in" },
  // The end of the command brings its agent back, however long it runs (T-1719); a dev server brings nobody back.
  { name: "quiet for two hours, its agent back when a command ends", quietFor: 2 * HOUR, background: "wakes", ball: "waiting", on: "command", server: "nothing" },
  { name: "quiet for two hours beside a process that wakes nobody", quietFor: 2 * HOUR, background: "silent", ball: "nobody", on: "nobody", server: "check_in" },
  // What an owner's Stop ended stays ended: no check-in; the page, seeing nothing else, says nobody is on it.
  { name: "its Run stopped in the middle of a turn", quietFor: null, ball: "nobody", on: "nobody", server: "nothing" },
  { name: "its agent at work on it", quietFor: null, atWork: true, ball: "working", on: "working", server: "nothing" },
  { name: "quiet for two hours, needing another Task first", quietFor: 2 * HOUR, heldUp: true, ball: "waiting", on: "task", server: "nothing" },
  { name: "quiet for two hours, waiting for a person's answer", quietFor: 2 * HOUR, waitsOnPerson: true, ball: "waiting", on: "person", server: "nothing" },
  { name: "to do, quiet for two hours", quietFor: 2 * HOUR, status: "todo", ball: "waiting", on: "start", server: "check_in" },
];
