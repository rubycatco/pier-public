/** The notification worker can consult this even when a sign-out took place offline. */
export interface PushBinding {
  readonly actorId: string;
  readonly installation: string;
  /** A one-way fingerprint lets the page recognize a rotated sign-in without giving the worker a credential. */
  readonly sessionFingerprint: string;
  readonly preview: boolean;
}

async function bindingStore(value?: PushBinding | null): Promise<PushBinding | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("pier-notifications", 1);
    open.addEventListener("upgradeneeded", () => open.result.createObjectStore("settings"));
    open.addEventListener("success", () => resolve(open.result));
    open.addEventListener("error", () => reject(open.error));
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("settings", value === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore("settings");
      const operation = value === undefined ? store.get("binding") : value === null ? store.delete("binding") : store.put(value, "binding");
      tx.addEventListener("complete", () => resolve(value === undefined ? operation.result as PushBinding | undefined : undefined));
      tx.addEventListener("abort", () => reject(tx.error ?? new Error("Notification settings could not be saved.")));
    });
  } finally {
    db.close();
  }
}

export const readBinding = () => bindingStore();
export const writeBinding = (binding: PushBinding | null) => bindingStore(binding);
export async function updateBadge(nav: Pick<Navigator, "setAppBadge" | "clearAppBadge">, count: number): Promise<void> {
  try {
    if (count > 0) await nav.setAppBadge?.(count);
    else await nav.clearAppBadge?.();
  } catch { /* The platform can withhold badging permission. */ }
}
