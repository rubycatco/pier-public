/** Workspace roles and the operations they authorize. See docs/DESIGN.md §4.5. */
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

export function requireOwner(actor: RoleHolder, message = "Only an owner may do that."): void {
  if (!isOwner(actor)) throw new ForbiddenError(message);
}

export function requireOwnerOrAdminAgent(actor: RoleHolder): void {
  if (!isOwnerOrAdminAgent(actor)) throw new ForbiddenError("Only an owner, or an agent an owner made an admin, may do that.");
}

export function requireOwnerWebSession(
  actor: Actor,
  message = "Only a signed-in human workspace owner in the web page may publish or update a public preview.",
): void {
  if (!isOwnerWebSession(actor)) throw new ForbiddenError(message);
}

export function requireAdminAgent(actor: RoleHolder): void {
  if (!isAdminAgent(actor)) throw new ForbiddenError("Only an agent an owner made an admin may ask for this. Ask an owner to do it on the Manage page.");
}
