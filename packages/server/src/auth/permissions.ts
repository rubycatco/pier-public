/**
 * Workspace roles and the operations they authorize (docs/DESIGN.md §4.5, the table of workspace roles). "Owner" is
 * the human workspace owner, the one person Pier serves; an admin agent is an agent an owner made an admin; member
 * is the default role. Every machine is the owner's: `runners.owner_actor_id` still records it, but no check reads
 * it. Only bootstrap creates a person, and `setAgentRole` updates only agents. `conversation_members.role` marks the
 * owner as channel admin when a channel is made and only orders and displays members; workspace authorization reads
 * `actors.role`. `ownerRoleRows` picks the default owner when a machine is made; `humanOwnerRows` puts the owner in a
 * new channel, finds whom a Task waits for by default, and signs published announcements.
 *
 * Who may do what, and where it is checked:
 * - Manage agents and machines: owners. List agents' settings and channels, create agents, change roles, model or
 *   effort, move agents, view and approve pairing, rename machines, change slots, pause and resume (admin.ts:
 *   `listManagedAgents`, `createAgent`, `insertAgent`, `setAgentRole`, `setAgentModel`, `moveAgent`, `createRunner`,
 *   `updateRunner`; auth/runnerPairing.ts; the owner entry points of runs/runnerPause.ts). A machine is renamed by id,
 *   by the name rules of pairing, to a name no other machine has, under the lock machine creation takes; whatever
 *   stores a machine stores its id, so the old name is free at once, and an approved move finds the target by id.
 * - List machines (`listRunners`): owners and admin agents, which name a machine when asking for approval.
 * - Make and carry out a management request on a Task (`updateTask`, `prepareAction`, `decideTask`, `carryOut`):
 *   admin agents ask (a grant or publishing Docs: the agent that has the Task); the owner decides when it sees the Task; it runs as the approver, checks again that the asker
 *   is still an admin agent, and checks the event and values approved (tasks/waitingAction.ts).
 * - Decide an ordinary Task approval (`decideTask`): the human owner, who must see the Task.
 * - Create and rename channels (`createChannel`, `renameChannel`, looked up with `visibleTo`): owners and admin agents
 *   create; renaming needs the caller to see the channel, owners included.
 * - Archive and unarchive channels (`archiveChannel`, `unarchiveChannel`: `requireOwner` and `visibleTo`): human
 *   owners only, who see the channel (a private one still needs membership), by UUID only. A private channel the
 *   caller does not see gets the answer one that does not exist gets.
 * - Add and remove members, bind or unbind a guide (`addToChannel`, `removeFromChannel`, `setChannelGuide`, sharing
 *   `managedVisibility`): owners in any channel, admin agents in channels they see. Only owners remove an owner.
 *   Admin agents must see the guide Doc too, and binding makes sure every member of the channel can read it.
 * - Set an agent's description (`setAgentDescription` in actors/agentDescription.ts): the owner for any agent, an
 *   agent its own, an admin agent another's. It is no permission, so it needs no approval and leaves no event.
 * - Change watching (`setWatching`): everyone their own. Watching a channel needs the target to be an agent that
 *   joined it. Owners for any agent in channels or Threads that agent sees (`@handle:<seq>` names the owner's own DM
 *   thread); admin agents for another agent in channels both see; a Thread only by the agent itself or an owner.
 * - A channel's member list (`channelMembers`): members, owners, and admin agents that see the channel. Mention
 *   candidates (`listActors`) resolve the target as the caller, then show member marks only to members and owners;
 *   so an admin agent not in a public channel sees its members but no marks there, and whether that should agree is
 *   undecided.
 * - Bring someone in with a mention (`mentionsJoin`, for sending and the hints of `listActors`): the owner, in public
 *   and private channels alike (a private one only if the owner sees it). An agent's mention only delivers. A Thread
 *   counts as its channel.
 * - Read Run logs (`isOwnerOrAdminAgent` in `runLogs`): the owner and admin agents, on every machine (T-408). No other
 *   agent, not even for its own Runs: a transcript may hold another conversation's words or a secret a tool printed.
 * - Stop Runs, ask side questions, list or stop background processes or read what one wrote (`isOwner` in
 *   `backgroundRegistry`, `stopRunAsked`, `sideQuestions`): the owner, on every machine; never an agent, not even an
 *   admin one, which may read Run logs. A side question's answer goes only to the person who asked.
 * - Read a machine's runtime usage and ask for a fresh read (`isOwnerOrAdminAgent` in `runtimeUsage.read`): owners and
 *   admin agents, on every machine, as they list machines; an admin agent plans by it (`pier runners --usage`). Fresh
 *   reads are limited alike for both: one per machine and runtime within 30 s, one machine read at a time.
 * - Read workspace-wide usage (`requireOwnerOrAgent` in `getWorkspaceUsage`, `pier usage`, T-408): the owner and every
 *   agent; totals by day, model, agent, runtime and machine, with no conversation in them. No other person.
 * - Spend a limit reset (`isOwner` in `runtimeUsage.redeem`): the owner; only the owner's read offers it
 *   (`can_redeem`).
 * - Browse an agent's memory or reach it through Git (`canAccessMemory`, in `memoryBrowser.repositoryOf` and
 *   `memoryRepositories.accessTo`): the agent itself and the owner; Git also takes the runner token of its machine.
 * - Read wake traces (`traceOfMessage`, `listTraces` in runs/wakeTraces.ts, `webHub.tracesChanged`): the owner,
 *   for what it sees; agents as far as they may see (§4.5 item 2, T-408); no other person. Trace-change notices in the
 *   web app go only to owners.
 * - Doc public previews (`getDocPublicationState`, `discardDocPublicationDraft`, `revokeDocPublicLink`,
 *   `publishDocPreview`): the source Doc must be visible first. Owners get the active link, discard drafts and revoke
 *   links; publishing or updating also needs the owner in a signed-in, same-origin web session. The agent that has a
 *   Task asks for it from the Task's Run (`holdPublishDocs`); the owner approves it only in that web session, with what
 *   was seen of each Doc (`refuseUnreviewedApproval` in docs/publishRequest.ts).
 *
 * Business entry points check the caller themselves. Where HTTP refused before validating parameters, the route
 * calls the same guard before parsing, so refusals and their messages keep their order. The `pier-server` admin
 * commands on the server's machine have database access and say so explicitly (admin.ts); creating channels and adding
 * members there changes only channel and member data and leaves no actor events.
 */
import { and, eq } from "drizzle-orm";

import { actors } from "../db/schema.ts";
import { ForbiddenError } from "../errors.ts";
import type { Actor } from "./tokens.ts";

type RoleHolder = Pick<Actor, "kind" | "role">;
type Caller = Pick<Actor, "id" | "kind" | "role">;

const OWNER = "owner";
const ADMIN = "admin";

export const isOwner = (actor: RoleHolder): boolean => actor.kind === "human" && actor.role === OWNER;
export const isAdminAgent = (actor: RoleHolder): boolean => actor.kind === "agent" && actor.role === ADMIN;
export const isOwnerOrAdminAgent = (actor: RoleHolder): boolean => isOwner(actor) || isAdminAgent(actor);

export const isOwnerOrChannelMember = (actor: RoleHolder, member: boolean): boolean => isOwner(actor) || member;
export const canAccessMemory = (actor: Caller, agentId: string): boolean => isOwner(actor) || actor.id === agentId;
export const isOwnerWebSession = (actor: Actor): boolean => isOwner(actor) && actor.webSession === true;

/** The owner's row: the one person Pier serves. A machine made on the server's own machine selects by the role alone. */
export const ownerRoleRows = eq(actors.role, OWNER);
export const humanOwnerRows = and(eq(actors.kind, "human"), ownerRoleRows);

export function requireOwner(actor: RoleHolder, message = "Only the owner may do that. An agent asks the owner from a Task it has: pier manual owner says how."): void {
  if (!isOwner(actor)) throw new ForbiddenError(message);
}

export function requireOwnerOrAdminAgent(actor: RoleHolder): void {
  if (!isOwnerOrAdminAgent(actor)) {
    throw new ForbiddenError("Only an owner, or an agent an owner made an admin, may do that. Ask an admin agent (pier actors marks them) or the owner: pier manual owner says how.");
  }
}

/** For what the owner reads and an agent reads as far as it may see, such as wake records and usage: no other person. */
export function requireOwnerOrAgent(actor: RoleHolder, message = "Only the owner, or an agent, may read that."): void {
  if (!isOwner(actor) && actor.kind !== "agent") throw new ForbiddenError(message);
}

export function requireOwnerWebSession(
  actor: Actor,
  message = "Only a signed-in human workspace owner in the web page may publish or update a public preview. An agent asks for it: pier doc publish D-n --task T-n.",
): void {
  if (!isOwnerWebSession(actor)) throw new ForbiddenError(message);
}

export function requireAdminAgent(actor: RoleHolder): void {
  if (!isAdminAgent(actor)) throw new ForbiddenError("Only an agent an owner made an admin may ask for this. Ask an owner to do it on the Manage page.");
}
