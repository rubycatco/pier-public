import { describe, expect, it } from "vitest";

import {
  canAccessMemory, canManageRunner, isAdminAgent, isHumanOwnerOrAdmin, isOwner, isOwnerOrAdminAgent,
  isOwnerWebSession, ownsRunner, isOwnerOrChannelMember,
} from "./permissions.ts";

describe("workspace permissions", () => {
  it.each([
    { kind: "human", role: "owner", owner: true, adminAgent: false, humanManager: true },
    { kind: "human", role: "admin", owner: false, adminAgent: false, humanManager: true },
    { kind: "human", role: "member", owner: false, adminAgent: false, humanManager: false },
    { kind: "agent", role: "admin", owner: false, adminAgent: true, humanManager: false },
    { kind: "agent", role: "member", owner: false, adminAgent: false, humanManager: false },
    { kind: "agent", role: "owner", owner: false, adminAgent: false, humanManager: false },
  ] as const)("checks a $kind with role $role against both its own resources and another actor's", ({ kind, role, owner, adminAgent, humanManager }) => {
    const actor = { id: "self", handle: "caller", kind, role };
    expect(isOwner(actor)).toBe(owner);
    expect(isAdminAgent(actor)).toBe(adminAgent);
    expect(isOwnerOrAdminAgent(actor)).toBe(owner || adminAgent);
    expect(isHumanOwnerOrAdmin(actor)).toBe(humanManager);
    expect(ownsRunner(actor, "self")).toBe(kind === "human");
    expect(ownsRunner(actor, "other")).toBe(false);
    expect(canManageRunner(actor, "self")).toBe(kind === "human");
    expect(canManageRunner(actor, "other")).toBe(humanManager);
    expect(canAccessMemory(actor, "self")).toBe(true);
    expect(canAccessMemory(actor, "other")).toBe(humanManager);
    expect(isOwnerOrChannelMember(actor, false)).toBe(owner);
    expect(isOwnerOrChannelMember(actor, true)).toBe(true);
    expect(isOwnerWebSession(actor)).toBe(false);
    expect(isOwnerWebSession({ ...actor, webSession: true })).toBe(owner);
  });
});
