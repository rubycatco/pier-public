import { describe, expect, it } from "vitest";

import type { GithubSetupResponse } from "@pier/shared/protocol";

import { appsUrl, githubStatus, registrationUrl, unreachableReason, validOrganization } from "./githubSetup.ts";

const NOW = Date.parse("2026-12-15T18:30:00Z");
const setup = (values: Partial<GithubSetupResponse> = {}): GithubSetupResponse => ({
  webhook_path: "/api/github/webhook",
  secret: "pier",
  stored_at: "2026-12-15T18:00:00.000Z",
  since: "2026-12-15T18:00:00.000Z",
  last_verified_at: null,
  last_rejected_at: null,
  ...values,
});

describe("the registration link", () => {
  it("fills in this server's address, read-only permissions and the four events, and comes back here", () => {
    const link = new URL(registrationUrl({ origin: "https://pier.example.com", webhookPath: "/api/github/webhook", account: { kind: "personal" }, anyAccount: false }));
    expect(link.origin + link.pathname).toBe("https://github.com/settings/apps/new");
    expect(Object.fromEntries([...link.searchParams].filter(([name]) => name !== "events[]"))).toEqual({
      url: "https://pier.example.com",
      webhook_active: "true",
      webhook_url: "https://pier.example.com/api/github/webhook",
      public: "false",
      pull_requests: "read",
      checks: "read",
      issues: "read",
      setup_url: "https://pier.example.com/#/manage?section=github",
    });
    expect(link.searchParams.getAll("events[]")).toEqual(["pull_request", "pull_request_review", "issue_comment", "check_suite"]);
  });

  it("goes to an organization's settings, and is public when the repositories are under several accounts", () => {
    const link = new URL(registrationUrl({ origin: "https://pier.example.com", webhookPath: "/api/github/webhook", account: { kind: "organization", name: " acme " }, anyAccount: true }));
    expect(link.pathname).toBe("/organizations/acme/settings/apps/new");
    expect(link.searchParams.get("public")).toBe("true");
    expect(appsUrl({ kind: "organization", name: "acme" })).toBe("https://github.com/organizations/acme/settings/apps");
    expect(appsUrl({ kind: "personal" })).toBe("https://github.com/settings/apps");
  });

  it("takes only names GitHub allows for an organization", () => {
    for (const name of ["acme", "acme-labs", "a", "A1-b2"]) expect(validOrganization(name), name).toBe(true);
    for (const name of ["", "-acme", "acme-", "ac--me", "acme/labs", "a".repeat(40), "acme labs"]) expect(validOrganization(name), name).toBe(false);
  });
});

describe("whether GitHub can reach this address", () => {
  it("cannot for this computer's or its network's addresses", () => {
    for (const hostname of ["localhost", "127.0.0.1", "[::1]", "pier.local", "box.lan", "10.1.2.3", "192.168.1.5", "172.20.0.4", "100.101.1.2", "[fd12:3456::1]", "mini"]) {
      expect(unreachableReason({ hostname }), hostname).toMatch(/cannot reach/);
    }
  });

  it("may for a public name or address", () => {
    for (const hostname of ["pier.example.com", "203.0.113.7", "172.32.0.1", "[2001:db8::1]"]) expect(unreachableReason({ hostname }), hostname).toBeUndefined();
  });
});

describe("the status", () => {
  it("is not set up without a secret", () => {
    expect(githubStatus(setup({ secret: "none", stored_at: null }), NOW).main).toMatchObject({ tone: "neutral", label: "Not set up" });
  });

  it("waits, since the server started, until a delivery passes the check", () => {
    const { main } = githubStatus(setup({ secret: "env", stored_at: null }), NOW, "UTC");
    expect(main).toMatchObject({ tone: "amber", label: "Waiting" });
    expect(main.text).toContain("since the server started 30 min ago");
  });

  it("says when a delivery last passed, and not that the App is installed", () => {
    const { main, rejected } = githubStatus(setup({ last_verified_at: "2026-12-15T18:27:00.000Z" }), NOW, "UTC");
    expect(main).toEqual({ tone: "emerald", label: "Working", text: "Last verified delivery 3 min ago." });
    expect(main.text).not.toMatch(/install/i);
    expect(rejected).toBeUndefined();
  });

  it("says apart that requests failed the check, without hiding a pass or blaming GitHub", () => {
    const { main, rejected } = githubStatus(setup({ last_verified_at: "2026-12-15T18:10:00.000Z", last_rejected_at: "2026-12-15T18:29:00.000Z" }), NOW, "UTC");
    expect(main.label).toBe("Working");
    expect(rejected).toContain("Some requests failed the signature check, the last 1 min ago");
    expect(rejected).toContain("Recent Deliveries");
  });
});
