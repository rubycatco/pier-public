import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client.ts";
import { resolveNotification } from "../ui/NotificationTarget.tsx";
import { notificationPath, showTaskPush } from "./pushHooks.ts";

const actorId = "00000000-0000-4000-a000-000000000001";
const payload = { actorId, ref: "T-17", installation: "one", badge: 2, title: "Request", body: "Review?" };
const me = { id: actorId, kind: "human", role: "member", handle: "jo" } as const;
describe("device notifications", () => {
  it("suppresses a signed-out installation and applies the device's latest preview choice", async () => {
    const showNotification = vi.fn(async () => {});
    const setAppBadge = vi.fn(async () => {});
    const sw = { registration: { showNotification }, navigator: { setAppBadge, clearAppBadge: vi.fn() }, clients: { openWindow: vi.fn(), matchAll: vi.fn() }, addEventListener: vi.fn() };
    await showTaskPush(sw, payload, undefined);
    expect(showNotification).not.toHaveBeenCalled();
    await showTaskPush(sw, payload, { actorId, installation: "one", sessionFingerprint: "current", preview: false });
    expect(showNotification).toHaveBeenCalledWith("Pier 有待处理事项", { tag: "pier-task-T-17", data: { actorId, ref: "T-17" } });
    expect(setAppBadge).toHaveBeenCalledWith(2);
  });
  it("keeps notification clicks on this instance and authenticates an old target before displaying it", async () => {
    expect(notificationPath(payload)).toBe(`/#/push/${actorId}/T-17`);
    expect(notificationPath({ ...payload, ref: "//other.example" })).toBe("/#/inbox");
    const api = { me: async () => ({ actor: me }), task: vi.fn().mockResolvedValue({ task: { ref: "T-17" } }) };
    expect(await resolveNotification(api, "another", "T-17")).toBe("#/inbox");
    expect(api.task).not.toHaveBeenCalled();
    expect(await resolveNotification(api, actorId, "T-17")).toBe("#/board?task=T-17");
    api.task.mockRejectedValue(new ApiError(404, "TASK_NOT_FOUND", "No longer visible"));
    expect(await resolveNotification(api, actorId, "T-17")).toBe("#/inbox");
    const signedOut = new ApiError(401, "UNAUTHENTICATED", "Sign in again.");
    await expect(resolveNotification({ ...api, me: async () => { throw signedOut; } }, actorId, "T-17")).rejects.toBe(signedOut);
  });
});
