import { describe, expect, it } from "vitest";

import {
  canAccessMemory, isAdminAgent, isOwner, isOwnerOrAdminAgent, isOwnerWebSession, isOwnerOrChannelMember,
} from "./permissions.ts";

describe("workspace permissions", () => {
  it.each([
    { kind: "human", role: "owner", owner: true, adminAgent: false },
    { kind: "human", role: "admin", owner: false, adminAgent: false },
    { kind: "human", role: "member", owner: false, adminAgent: false },
    { kind: "agent", role: "admin", owner: false, adminAgent: true },
    { kind: "agent", role: "member", owner: false, adminAgent: false },
    { kind: "agent", role: "owner", owner: false, adminAgent: false },
  ] as const)("checks a $kind with role $role against both its own resources and another actor's", ({ kind, role, owner, adminAgent }) => {
    const actor = { id: "self", handle: "caller", kind, role };
    expect(isOwner(actor)).toBe(owner);
    expect(isAdminAgent(actor)).toBe(adminAgent);
    expect(isOwnerOrAdminAgent(actor)).toBe(owner || adminAgent);
    expect(canAccessMemory(actor, "self")).toBe(true);
    expect(canAccessMemory(actor, "other")).toBe(owner);
    expect(isOwnerOrChannelMember(actor, false)).toBe(owner);
    expect(isOwnerOrChannelMember(actor, true)).toBe(true);
    expect(isOwnerWebSession(actor)).toBe(false);
    expect(isOwnerWebSession({ ...actor, webSession: true })).toBe(owner);
  });
});
