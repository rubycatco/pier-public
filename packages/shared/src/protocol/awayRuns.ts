/**
 * A Task's Run on another computer than its agent's own (T-2503). Its daemon says which repositories a Task can start
 * in there (`RunnerMachineFrame.repositories`), and the server says in `run:start` that the Run is away.
 *
 * Away, the agent's directory holds nothing but its memory. So the Run starts only once that memory was read from the
 * server and, for a Task new to the computer, in the Task's worktree of the repository its `repo` label names. When
 * either cannot be had, it ends with `start_failed` and the reason, and its agent is not given work it cannot do.
 */

/** A daemon that says this in `runner:ready` heeds `away` on `run:start`. No other is given an away Run. */
export const AWAY_RUNS_FEATURE = "away_runs";

/** Most names in `RunnerMachineFrame.repositories`: those listed on the computer that a worktree can be made of; none when the list is gone. */
export const MACHINE_REPOSITORIES_LIMIT = 100;

/**
 * Why a Task does not start on the computer it would have to start on, the agent's own or another (server's
 * runs/placement.ts). None of these passes by itself: somebody changes it, or the Task.
 * - `closed`: its owner has not opened it to Tasks of agents whose own computer is another (`RunnerDto.open`, which people
 *   read as sharing new Tasks with other computers).
 * - `runtime_off`: the owner turned off the agent's runtime there. `runtime_missing`: it is not installed or not signed in there.
 * - `model_missing`: the runtime there does not offer the model the Task is to be written with, or not with that effort.
 * - `repository_missing`: its owner has not listed the repository the Task names, or no worktree can be made of it.
 * - `old_daemon`: its daemon does not say which repositories it has, or cannot start an agent away from its own computer.
 * - `no_repository`: the Task names no repository, and only one that does may start away from its agent's computer.
 * - `stays_home`: the agent's own computer is not open or has not listed the repository, or its runtime does not start in a
 *   worktree, so its new Tasks stay there.
 * - `unknown`: no computer has the name the Task gives.
 */
export const COMPUTER_OBSTACLES = ["closed", "runtime_off", "runtime_missing", "model_missing", "repository_missing", "old_daemon", "no_repository", "stays_home", "unknown"] as const;
export type ComputerObstacle = (typeof COMPUTER_OBSTACLES)[number];

/** The obstacle in words, as a sentence without its full stop that names the computer. */
export function computerObstacle(computer: string, obstacle: ComputerObstacle): string {
  switch (obstacle) {
    case "closed":
      return `${computer} does not share new Tasks with other computers`;
    case "runtime_off":
      return `the owner turned off its runtime on ${computer}`;
    case "runtime_missing":
      return `its runtime is not installed or not signed in on ${computer}`;
    case "model_missing":
      return `the model the Task is written with is not among those offered on ${computer}`;
    case "repository_missing":
      return `the Task's repository is not among those listed on ${computer}`;
    case "old_daemon":
      return `the daemon on ${computer} is too old to run an agent from another computer`;
    case "no_repository":
      return `the Task names no repository (label \`repo\`), so it cannot start on ${computer}`;
    case "stays_home":
      return `the agent's own computer does not share new Tasks or list the Task's repository, or its runtime cannot begin in a worktree, so its Tasks do not go to ${computer}`;
    case "unknown":
      return `there is no computer called ${computer}`;
  }
}

/**
 * Why a new Task was not started on a computer when the server chose among them: what keeps it from there until somebody
 * changes it, or how it was at that moment. `failed_there`: the Task's last try there failed, and another would do.
 * `no_less_busy`: it would have done too, with as much of its places for Tasks in use as the one chosen, or more.
 */
export type PassedOver = ComputerObstacle | "runner_offline" | "runner_paused" | "no_slot" | "usage_limit" | "account_unavailable" | "failed_there" | "no_less_busy";

/** That in words, as a sentence without its full stop that names the computer. */
export function passedOver(computer: string, why: PassedOver): string {
  switch (why) {
    case "runner_offline":
      return `${computer} was not connected`;
    case "runner_paused":
      return `${computer} was paused`;
    case "no_slot":
      return `${computer} had no place free`;
    case "usage_limit":
      return `the agent's account waited for a usage limit on ${computer}`;
    case "account_unavailable":
      return `the agent's account could not be used on ${computer}`;
    case "failed_there":
      return `the Task's last try on ${computer} had failed`;
    case "no_less_busy":
      return `${computer} was no less busy`;
    default:
      return computerObstacle(computer, why);
  }
}
