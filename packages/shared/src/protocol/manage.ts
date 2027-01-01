/**
 * What an owner manages from the web page: the computers that run agents
 * (runners), the agents, and who is in which channel. Also the pairing by
 * which `pier daemon login` adds a computer without carrying a token to it.
 */

import type { AgentPortrait } from "./avatar.ts";
import type { AgentClaudeAccountDto, ClaudeAccountRef, RunnerClaudeAccountsDto } from "./claudeAccounts.ts";
import type { DrainBusyKind, MachineDevice, MachineDiskDto, MachineMemoryDto, RunnerPauseDto, RuntimeCatalogDto } from "./daemonFrames.ts";
import type { RuntimeUsageWindowDto } from "./runtimeUsage.ts";
import type { CredentialLimitDto } from "./index.ts";

/** The runtimes a daemon can start (its `RUNTIME_KINDS`); it refuses any other when a Run starts. */
export const AGENT_RUNTIMES = ["claude", "codex", "antigravity", "pi", "kimi", "dsh", "minimax-code", "grok"] as const;

/** One of them. */
export type AgentRuntime = (typeof AGENT_RUNTIMES)[number];

/**
 * Default `task_slots` per runtime on a computer when none is stored in `runners.config.task_slots`:
 * up to `1 + task_slots` Runs may be at work at once per runtime, of which at most `task_slots` are for Tasks.
 */
export const DEFAULT_TASK_SLOTS = 4;

/** Upper sanity bound on `task_slots` set for a computer. */
export const MAX_TASK_SLOTS = 64;

/** Idle timers may run for up to one week. A longer delay can overflow Node's timer. */
export const MAX_IDLE_STOP_MINUTES = 7 * 24 * 60;

/** `POST /pair/start` (no sign-in): a computer asks to be added. */
export interface PairingStartBody {
  /** What the computer calls itself, such as its host name; shown to whoever approves it. */
  readonly machine: string;
}

export interface PairingStartResponse {
  readonly pairing_id: string;
  /** Only the daemon has it: it collects the token with it. */
  readonly secret: string;
  /** Shown to the person at the computer, who enters it in the web page; like `ABCD-EFGH`. */
  readonly code: string;
  readonly expires_at: string;
}

/** `POST /pair/claim` (no sign-in): asked until the pairing is approved. */
export interface PairingClaimBody {
  readonly pairing_id: string;
  readonly secret: string;
}

/** Approved: the runner's token, given this once. */
export type PairingClaimResponse =
  | { readonly status: "waiting" }
  | { readonly status: "approved"; readonly runner_name: string; readonly runner_token: string };

/** `GET /api/pairings/:code`: the computer waiting with the code. */
export interface PairingResponse {
  readonly machine: string;
}

/** `POST /api/pairings/:code/approve`: adds the waiting computer as the runner `name`. */
export interface ApprovePairingBody {
  readonly name: string;
}

export interface ApprovePairingResponse {
  readonly machine: string;
  readonly runner: string;
}

/** The installable CLI and daemon offered by this server. The URL is relative to its origin. */
export const RUNNER_PACKAGE_PATH = "/api/runner/package";
export interface RunnerPackageMetadata {
  readonly version: string;
  readonly gitSha: string;
  readonly sha256: string;
  readonly url: string;
  readonly protocols: readonly number[];
  /** The package can be installed by the one command of `INSTALL_SCRIPT_PATH`; older ones only by hand. */
  readonly installScript: boolean;
}

/** The script that adds a computer in one command: `curl -fsSL <server>/install.sh | sh -s -- <server>`. */
export const INSTALL_SCRIPT_PATH = "/install.sh";

/** A computer that runs agents. */
export interface RunnerDto {
  readonly id: string;
  readonly name: string;
  /** Its daemon is connected now. */
  readonly online: boolean;
  /** When its daemon last connected; null when it never has. */
  readonly connected_at: string | null;
  readonly created_at: string;
  /** The agents whose Runs start on it, by handle. */
  readonly agents: readonly string[];
  /** Runtimes the owner turned off on this computer. Older servers omit this field. */
  readonly disabled_runtimes?: readonly string[];
  /** What each runtime on it offered when its daemon last asked; null when it never has. */
  readonly runtimes: Readonly<Record<string, RuntimeCatalogDto>> | null;
  /** The Claude accounts on it; absent when no daemon that knows of them has connected, and from older servers. */
  readonly claude_accounts?: RunnerClaudeAccountsDto | undefined;
  /** The version its daemon said it is when it last connected; null when it never has. */
  readonly version: string | null;
  /** The commit that daemon was built from; null when it did not say. */
  readonly build_sha: string | null;
  /**
   * False when its daemon, when it last connected, spoke no protocol version this server speaks: it is given no
   * work until it is upgraded. Null when it never connected.
   */
  readonly speaks: boolean | null;
  /** Set while it is paused: given no new work until whoever paused it lifts it. */
  readonly pause: RunnerPauseDto | null;
  /** Whether it is given work now: online, ready, speaking a protocol of the server's, neither shutting down nor paused. */
  readonly accepts_work: boolean;
  /**
   * While it is paused and connected, which of its Runs its daemon last said keep it from coming to rest (T-737);
   * empty once it is at rest. Absent when it is not paused, or its daemon is too old to say.
   */
  readonly drain?: { readonly busy: readonly { readonly run_id: string; readonly why: DrainBusyKind }[]; readonly quiet: boolean; readonly reported_at: string } | undefined;
  /**
   * Its owner opened it to Tasks of agents whose own computer is another: a new Task may start here, and the computer reads
   * and saves the memory of the agent working on it. False unless opened. Absent from older servers.
   */
  readonly open?: boolean | undefined;
  /**
   * The repositories a Task can start in here (label `repo`), as its daemon last said, by name; kept while it is offline.
   * Null from a daemon too old to say, which takes no Task of another computer's agent. Absent from older servers.
   */
  readonly repositories?: readonly string[] | null | undefined;
  /**
   * How many Task Runs may be at work at once per runtime on this computer; one more slot per runtime
   * is kept for Runs outside Tasks (`1 + task_slots` total per runtime).
   */
  readonly task_slots: number;
  /** The owner's override for new Runs, or null to follow the daemon. Older servers omit it. */
  readonly idle_stop_minutes?: number | null | undefined;
  /** The connected daemon's own limit. Older daemons cannot apply overrides and omit this. */
  readonly default_idle_stop_minutes?: number | undefined;
  /**
   * Its memory and disk as its daemon last read them, each with when; kept while it is offline. Null for one its
   * daemon never read, such as from a daemon too old to report them.
   */
  readonly machine: {
    /** Absent if never reported. A generic computer has no specific device. */
    readonly device?: MachineDevice | null | undefined;
    readonly memory: MachineMemoryDto | null;
    readonly disk: MachineDiskDto | null;
  };
}

/** The last reported windows, without the account, credits or any spendable resets. */
export interface CachedRuntimeUsageDto {
  readonly runner_id: string;
  readonly runtime: string;
  /** One of the computer's other Claude accounts, by name; absent for its own sign-in, whose rows come first. */
  readonly account?: string | undefined;
  readonly read_at: string;
  readonly windows: readonly RuntimeUsageWindowDto[];
  /** The latest refresh failed and these windows are from an earlier read. */
  readonly refresh_failed?: boolean;
}

/** `GET /api/runners`. */
export interface RunnersResponse {
  readonly runners: readonly RunnerDto[];
  /** Only with `?usage=cached`. Listing computers never starts a runtime. */
  readonly usage?: readonly CachedRuntimeUsageDto[];
}

/**
 * `PATCH /api/runners/:id`, owners only: changes this computer's name, Task slots, idle timer, use of one runtime or
 * default Claude account.
 * At least one is given. The name follows the rules it had when paired, and no other computer may have it.
 */
export interface UpdateRunnerBody {
  /** Turning one off requires the list of non-archived agents the owner saw on it. */
  readonly runtime_change?:
    | { readonly runtime: AgentRuntime; readonly enabled: true }
    | { readonly runtime: AgentRuntime; readonly enabled: false; readonly agents: readonly string[] }
    | undefined;
  readonly name?: string | undefined;
  readonly task_slots?: number | undefined;
  /** Whole minutes. Zero disables the timer and null restores the machine's default. */
  readonly idle_stop_minutes?: number | null | undefined;
  /**
   * The Claude account for agents that have none of their own: one its daemon reports signed in now, by name and
   * `who`. Null for the computer's own sign-in, as before there were accounts.
   */
  readonly claude_default_account?: ClaudeAccountRef | null | undefined;
  /** Whether Tasks of agents whose own computer is another may start on it (`RunnerDto.open`). */
  readonly open?: boolean | undefined;
}

/** `PATCH /api/runners/:id`. */
export interface RunnerResponse {
  readonly runner: RunnerDto;
}

/** An agent as its owner sets it up. */
export interface ManagedAgentDto {
  readonly avatar_seed?: string | null | undefined;
  readonly handle: string;
  readonly runtime: string | null;
  readonly model: string | null;
  /** The runtime's own name for a reasoning effort; null leaves it to the runtime. */
  readonly effort: string | null;
  readonly runner_name: string | null;
  /** The computer it works on, by id: what stays the same when that computer is renamed (T-162). */
  readonly runner_id: string | null;
  /** The Claude accounts set for it before its computer's default: each turn begins on the first that can be used. Absent for none. */
  readonly claude_accounts?: readonly AgentClaudeAccountDto[] | undefined;
  /** Channels it is in, by name. */
  readonly channels: readonly string[];
  /** `admin`: it also manages the channels it can see (create, rename, members, guide, watching). Absent from an older server. */
  readonly role?: AgentRole | undefined;
  /** When an owner archived it; null when it is not. Absent from older servers. */
  readonly archived_at?: string | null | undefined;
}

/** What an agent may be: never an owner, which only a person is. */
export type AgentRole = "admin" | "member";

/** `GET /api/agents`. */
export interface ManagedAgentsResponse {
  readonly agents: readonly ManagedAgentDto[];
}

/** `POST /api/agents`. */
export interface CreateAgentBody {
  readonly handle: string;
  readonly runtime: string;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** By name; may be left out when there is only one. */
  readonly runner?: string | undefined;
  /** By name; left out: `#general`, when there is one. */
  readonly channels?: readonly string[] | undefined;
}

/**
 * `PATCH /api/agents/:handle`. `model: null` and `effort: null` leave them to the runtime; `runner` moves it; `role`
 * makes it an admin, or a member again. `runtime` switches it to another runtime, which ends its idle Runs as a move
 * does and sets model and effort to the ones given with it, or to the new runtime's defaults. `description` sets what
 * it is for. `handle` renames it: its old handle still names it, and no one else may take it. Owners only.
 */
export interface UpdateAgentBody {
  readonly handle?: string | undefined;
  /** An agent portrait ID, or null to restore the default. */
  readonly avatar_seed?: AgentPortrait | null | undefined;
  readonly runtime?: AgentRuntime | undefined;
  /** When editing the model or effort without switching runtime, require that this is still the agent's runtime. */
  readonly if_runtime?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
  readonly runner?: string | undefined;
  /**
   * The Claude accounts it uses, in order and each once, as its computer reports them signed in now; an empty list leaves
   * it to the computer's default. Each turn begins on the first with included usage left, and none on an account that is not
   * among them. For an agent of another runtime they pay for the Claude reviews of its Tasks. A turn at work finishes on the
   * account it began with.
   */
  readonly claude_accounts?: readonly ClaudeAccountRef[] | undefined;
  readonly role?: AgentRole | undefined;
  /** What the agent is for, as `PUT /api/agents/:handle/description` takes it, saved in the same transaction. */
  readonly description?: string | null | undefined;
}

/** Most characters an agent's description may have, once trimmed. */
export const AGENT_DESCRIPTION_MAX_LENGTH = 300;

/**
 * `PUT /api/agents/:handle/description`: what the agent is for, shown by `pier actors`, channel member lists, Manage
 * and its details. The owner sets any agent's, an agent its own, an admin agent another's. Trimmed; empty or null
 * clears it. At most `AGENT_DESCRIPTION_MAX_LENGTH` characters, line breaks allowed, no other control characters.
 */
export interface SetAgentDescriptionBody {
  readonly description: string | null;
}

/** The answer to it: the description as saved, null when cleared. */
export interface AgentDescriptionResponse {
  readonly agent: { readonly handle: string; readonly description: string | null };
}

/**
 * `POST /api/channels`: owners, and admin agents. The owners join as its admins, and an agent that makes one joins it
 * too.
 */
export interface CreateChannelBody {
  readonly name: string;
  readonly private: boolean;
  readonly members?: readonly string[] | undefined;
}

/** The answer to it. */
export interface CreateChannelResponse {
  readonly channel: { readonly name: string; readonly private: boolean; readonly members: readonly string[] };
}

/**
 * The answer to `POST /api/channels/:name/members` and `DELETE /api/channels/:name/members/:handle`: what changed, and
 * who is in the channel now. `members` is null when the caller may no longer see who is, such as after taking itself
 * out of a private channel. `added`, `already_in` and `removed` are absent from an older server.
 */
export interface ChannelMembershipResponse {
  readonly channel?: string;
  readonly added?: readonly string[];
  readonly already_in?: readonly string[];
  readonly removed?: string;
  readonly members: ChannelMembersResponse["members"] | null;
}

/**
 * `PATCH /api/channels/:name`: renames the channel. Owners, and admin agents where they can see it. Its old name joins its `former_names`, which still
 * name it while it is open and which no other channel may take meanwhile.
 */
export interface RenameChannelBody {
  readonly name: string;
}

/** The answer to it: the channel as it is called now. */
export interface RenameChannelResponse {
  readonly channel: {
    readonly name: string;
    readonly private: boolean;
    readonly former_names: readonly string[];
  };
}

/**
 * `POST /api/agents/:handle/archive`: nothing wakes the agent any more, nobody can give it a Task, and lists leave it
 * out. Its Runs end and the returns it set (`pier wake`) are called off. Refused while it has a Task that is not
 * closed, or a Task waits for its answer. Owners only. `POST /api/agents/:handle/unarchive` undoes it.
 */
export interface ArchiveAgentResponse {
  readonly agent: {
    readonly handle: string;
    /** Null once unarchived. */
    readonly archived_at: string | null;
  };
  /** How many Runs the archive ended, and how many returns it called off. Zero when it was archived already. */
  readonly ended_runs: number;
  readonly canceled_wakes: number;
}

/** `POST /api/channels/:id/archive`: archives the channel. Owners only, addressed by channel id. */
export interface ArchiveChannelResponse {
  readonly channel: {
    readonly id: string;
    readonly name: string;
    readonly private: boolean;
    readonly archived_at: string;
  };
}

/**
 * `POST /api/channels/:id/unarchive`: restores an archived channel. Owners only, addressed by channel id.
 * Optional `name` picks a new name when the channel's previous name was taken while it was archived.
 */
export interface UnarchiveChannelBody {
  readonly name?: string | undefined;
}

/** The answer to it: the restored open channel. */
export interface UnarchiveChannelResponse {
  readonly channel: {
    readonly id: string;
    readonly name: string;
    readonly private: boolean;
    readonly former_names: readonly string[];
    readonly archived_at: null;
  };
}

/** `POST /api/channels/:name/members`. */
export interface AddChannelMembersBody {
  readonly handles: readonly string[];
}

/**
 * `POST /api/channels/:name/guide`: the Doc an agent's new session in the channel is shown, such as `D-2`; null for
 * none. Owners, and admin agents where they can see the channel and the Doc. Everyone in the channel must be able to see the Doc.
 */
export interface SetChannelGuideBody {
  readonly doc: string | null;
}

/** The answer to it: the channel's guide now. */
export interface ChannelGuideResponse {
  readonly channel: string;
  readonly guide: ChannelGuideDto | null;
}

/** A channel's guide, as the caller sees it. */
export interface ChannelGuideDto {
  /** Such as `D-2`. */
  readonly doc: string;
  readonly title: string;
  readonly version: number;
}

/**
 * `POST /api/conversations/:target/watch`: whether an agent watches a channel it is in, or an actor follows a thread.
 * Without `handle`, the caller. Anyone for themselves, or an owner for any agent.
 */
export interface WatchBody {
  readonly handle?: string | undefined;
  readonly on: boolean;
}

/**
 * The answer: whether the one it was for watches the channel now (a person's new message there wakes it), or
 * follows the thread (its replies reach its inbox, and a person's replies wake it).
 */
export interface WatchResponse {
  readonly target: string;
  readonly handle: string;
  readonly watching: boolean;
}

/** `GET /api/channels/:name/members`: who is in a channel, for those who are in it and for owners. */
export interface ChannelMembersResponse {
  readonly members: readonly {
    readonly handle: string;
    readonly kind: "human" | "agent";
    readonly display_name: string;
    readonly role: "admin" | "member";
    /** A saved portrait ID or legacy seed. Older servers may omit this field. */
    readonly avatar_seed?: string | null;
    /** Agents only: whether it watches the channel; on standby otherwise. Absent for a person, and from an older server. */
    readonly watching?: boolean;
    /** Agents only, as in `AgentDetailsResponse.agent`. */
    readonly description?: string | null;
    readonly runtime?: string | null;
    readonly usage_limit?: CredentialLimitDto | null;
  }[];
}

/** `POST /api/runners/:id/pause` (an owner) and `POST /api/runner/pause` (the runner's own daemon, by its token). */
export interface RunnerPauseBody {
  /** Chosen by the runner's daemon, so it can lift exactly its own pause; an owner's pause is given one. */
  readonly id?: string | undefined;
  readonly reason?: string | undefined;
}

/** What a pause request leaves: the pause that holds the runner now. */
export interface RunnerPauseResponse {
  readonly pause: RunnerPauseDto;
}

/** `DELETE /api/runner/pause/:id`, `DELETE /api/runners/:id/pause`: whether a pause was lifted, or there was none. */
export interface RunnerResumeResponse {
  readonly lifted: boolean;
}

/** One Run live on a runner, as its daemon's upgrade sees it. */
export interface RunnerLiveRunDto {
  readonly id: string;
  /** The agent's handle, without the `@`. */
  readonly agent: string;
  /** In a turn, or starting one; a Run between turns is not. */
  readonly at_work: boolean;
  /** `T-42` for a Run of a Task, else null. */
  readonly task: string | null;
  readonly conversation_id: string;
}

/** `GET /api/runner`, by the runner's own token: what the server knows of it. */
export interface RunnerSelfResponse {
  readonly runner: RunnerDto;
  /** The protocol versions this server speaks (`RUNNER_PROTOCOLS`). */
  readonly server_protocols: readonly number[];
  readonly runs: readonly RunnerLiveRunDto[];
  /**
   * What the server asked of the daemon outside any Run's turn and is still waiting on: side questions and limit
   * resets. A paused runner is asked no new ones, so these only go down.
   */
  readonly in_flight: { readonly side_questions: number; readonly limit_resets: number };
}

/**
 * `GET /api/github`, for the owner: how the GitHub App's webhook stands (T-887). `secret` says where the secret in
 * use comes from: the server's environment, the one made on the Manage page, or none. Deliveries are remembered by
 * the server process since `since`, for the current secret only, and only when they passed or failed its check.
 */
export interface GithubSetupResponse {
  /** Where GitHub delivers, on this server's own address. */
  readonly webhook_path: string;
  readonly secret: "env" | "pier" | "none";
  /** When the secret kept by Pier was made; set while the environment's is used too, and null when there is none. */
  readonly stored_at: string | null;
  readonly since: string;
  readonly last_verified_at: string | null;
  readonly last_rejected_at: string | null;
}

/** `POST /api/github/secret`, the owner in the web page: a new secret in place of Pier's, shown this once. */
export interface GithubSecretResponse {
  readonly secret: string;
  readonly created_at: string;
}
