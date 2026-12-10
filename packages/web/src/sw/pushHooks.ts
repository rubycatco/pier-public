import { TASK_REF_PATTERN, UUID_PATTERN, type TaskPush } from "@pier/shared/protocol";
import { readBinding, updateBadge, type PushBinding } from "../pwa/pushBinding.ts";

type Target = Pick<TaskPush, "actorId" | "ref">;

function isTarget(value: unknown): value is Target {
  if (typeof value !== "object" || value === null) return false;
  return "actorId" in value && typeof value.actorId === "string" && UUID_PATTERN.test(value.actorId)
    && "ref" in value && typeof value.ref === "string" && TASK_REF_PATTERN.test(value.ref);
}

export interface PushServiceWorkerScope {
  readonly registration: Pick<ServiceWorkerRegistration, "showNotification">;
  readonly navigator: Pick<Navigator, "setAppBadge" | "clearAppBadge">;
  readonly clients: {
    openWindow(url: string): Promise<unknown>;
    matchAll(options: { type: "window" }): Promise<readonly { postMessage(message: unknown, transfer: Transferable[]): void }[]>;
  };
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

export async function showTaskPush(sw: PushServiceWorkerScope, data: TaskPush, binding: PushBinding | undefined) {
  if (!isTarget(data) || !binding || binding.actorId !== data.actorId || binding.installation !== data.installation) return;
  const target: Target = { actorId: data.actorId, ref: data.ref };
  await sw.registration.showNotification(binding.preview ? data.title : "Pier 有待处理事项", {
    ...(binding.preview && data.body ? { body: data.body } : {}),
    data: target, tag: `pier-task-${data.ref}`,
  });
  if (Number.isSafeInteger(data.badge) && data.badge >= 0) await updateBadge(sw.navigator, data.badge);
}

export function notificationPath(data: unknown): string {
  return isTarget(data) ? `/#/push/${data.actorId}/${data.ref}` : "/#/inbox";
}

export function registerPushHandlers(sw: PushServiceWorkerScope): void {
  sw.addEventListener("push", raw => {
    const event = raw as { data: { json(): TaskPush } | null; waitUntil(promise: Promise<void>): void };
    if (event.data) {
      const payload = event.data.json();
      event.waitUntil(readBinding().then(binding => showTaskPush(sw, payload, binding)));
    }
  });
  sw.addEventListener("notificationclick", raw => {
    const event = raw as { notification: Notification; waitUntil(promise: Promise<unknown>): void };
    event.notification.close();
    event.waitUntil(sw.clients.openWindow(notificationPath(event.notification.data)));
  });
  sw.addEventListener("pushsubscriptionchange", raw => {
    const event = raw as { waitUntil(promise: Promise<void>): void };
    event.waitUntil(sw.clients.matchAll({ type: "window" }).then(clients => {
      for (const client of clients) client.postMessage("pier:push-subscription-changed", []);
    }));
  });
}
