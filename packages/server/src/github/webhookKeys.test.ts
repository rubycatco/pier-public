import { describe, expect, it } from "vitest";

import { githubWebhookKeys, type StoredWebhookSecret, type WebhookSecretStore } from "./webhookKeys.ts";

/** Readable and low in entropy, so that the public snapshot's gitleaks scan does not take it for a key. */
const ENV_SECRET = "webhook-test-secret-not-a-real-one";

/** Kept in memory, counting its reads, as the database row would be kept. */
function memoryStore(): WebhookSecretStore & { reads: number; row: StoredWebhookSecret | undefined } {
  let made = 0;
  const store = {
    reads: 0,
    row: undefined as StoredWebhookSecret | undefined,
    async load() {
      store.reads += 1;
      return store.row;
    },
    async replace(secret: string) {
      made += 1;
      store.row = { id: `made-${made}`, secret, createdAt: new Date(Date.UTC(2026, 11, 15, 12, made)) };
      return store.row;
    },
    async remove() {
      store.row = undefined;
    },
  };
  return store;
}

const noop = (): void => {};

describe("the webhook secret in use", () => {
  it("is none until the owner makes one, then that one, read from the store once", async () => {
    const store = memoryStore();
    const keys = githubWebhookKeys({ envSecret: undefined, store });
    expect(await keys.current()).toBeUndefined();
    expect((await keys.state()).source).toBe("none");
    const made = await keys.generate();
    expect(made.secret).toMatch(/^[0-9a-f]{64}$/);
    for (let i = 0; i < 3; i += 1) expect(await keys.current()).toEqual({ id: made.id, secret: made.secret });
    expect(store.reads).toBe(1);
    expect(await keys.state()).toMatchObject({ source: "pier", storedAt: made.createdAt });
  });

  it("is the stored one after a restart, and none once removed", async () => {
    const store = memoryStore();
    const made = await githubWebhookKeys({ envSecret: undefined, store }).generate();
    const restarted = githubWebhookKeys({ envSecret: undefined, store });
    expect((await restarted.current())?.secret).toBe(made.secret);
    await restarted.remove();
    expect(await restarted.current()).toBeUndefined();
    expect((await restarted.state()).source).toBe("none");
  });

  it("is the environment's while it has one: none can be made, and a stored one waits, said, until the variable goes", async () => {
    // Pier's first, then the environment's, then the environment's removed: the stored one is back, as the page said it would be.
    const store = memoryStore();
    const made = await githubWebhookKeys({ envSecret: undefined, store }).generate();
    const withEnv = githubWebhookKeys({ envSecret: ENV_SECRET, store });
    expect(await withEnv.current()).toEqual({ id: "env", secret: ENV_SECRET });
    expect(await withEnv.state()).toMatchObject({ source: "env", storedAt: made.createdAt });
    await expect(withEnv.generate()).rejects.toThrow(/PIER_GITHUB_WEBHOOK_SECRET/);
    expect(store.row).toEqual(made);
    const envRemoved = githubWebhookKeys({ envSecret: undefined, store });
    expect(await envRemoved.current()).toEqual({ id: made.id, secret: made.secret });

    // Removing the stored one while the environment's is used leaves nothing to come back.
    await withEnv.remove();
    expect(await withEnv.state()).toMatchObject({ source: "env", storedAt: undefined });
    expect(await githubWebhookKeys({ envSecret: undefined, store }).current()).toBeUndefined();
  });
});

describe("what is known of deliveries", () => {
  it("is the last pass and the last failure for the current secret, started afresh by a new one", async () => {
    let clock = Date.UTC(2026, 11, 15, 18, 0);
    const keys = githubWebhookKeys({ envSecret: undefined, store: memoryStore(), now: () => new Date(clock) });
    const first = await keys.generate();
    const key = (await keys.current())!;
    clock += 1_000;
    keys.noteDelivery(key, "verified");
    clock += 1_000;
    keys.noteDelivery(key, "rejected");
    expect(await keys.state()).toMatchObject({ lastVerifiedAt: new Date(Date.UTC(2026, 11, 15, 18, 0, 1)), lastRejectedAt: new Date(Date.UTC(2026, 11, 15, 18, 0, 2)) });

    await keys.generate();
    expect(await keys.state()).toMatchObject({ lastVerifiedAt: undefined, lastRejectedAt: undefined });
    // A delivery checked with the old secret that finishes late marks nothing.
    keys.noteDelivery({ id: first.id, secret: first.secret }, "verified");
    expect((await keys.state()).lastVerifiedAt).toBeUndefined();
    keys.noteDelivery((await keys.current())!, "verified");
    const verifiedAt = (await keys.state()).lastVerifiedAt;
    expect(verifiedAt).toBeInstanceOf(Date);
    // Nor does it wipe what the new one has.
    keys.noteDelivery({ id: first.id, secret: first.secret }, "rejected");
    expect(await keys.state()).toMatchObject({ lastVerifiedAt: verifiedAt, lastRejectedAt: undefined });

    await keys.remove();
    keys.noteDelivery(key, "verified");
    expect(await keys.state()).toMatchObject({ source: "none", lastVerifiedAt: undefined });
  });

  it("starts empty in each process, from when it started", async () => {
    const started = new Date(Date.UTC(2026, 11, 15, 18, 0));
    const keys = githubWebhookKeys({ envSecret: ENV_SECRET, store: memoryStore(), now: () => started });
    expect(await keys.state()).toEqual({ source: "env", storedAt: undefined, since: started, lastVerifiedAt: undefined, lastRejectedAt: undefined });
  });

  it("is not set by a delivery whose secret was replaced while the stored one was being read", async () => {
    const store = memoryStore();
    const old = await githubWebhookKeys({ envSecret: undefined, store }).generate();
    let release = noop;
    const slow: WebhookSecretStore = {
      load: async () => {
        await new Promise<void>((resolve) => { release = resolve; });
        return old;
      },
      replace: (secret) => store.replace(secret),
      remove: () => store.remove(),
    };
    const keys = githubWebhookKeys({ envSecret: undefined, store: slow });
    const reading = keys.current();
    const made = await keys.generate();
    const meanwhile = (await keys.current())!;
    release();
    const checkedWith = (await reading)!;
    expect(checkedWith.id).toBe(old.id);
    expect(meanwhile.id).toBe(made.id);
    // The delivery checked with the new secret meanwhile counts; the late one with the old secret does not.
    keys.noteDelivery(meanwhile, "verified");
    keys.noteDelivery(checkedWith, "rejected");
    const state = await keys.state();
    expect(state.lastVerifiedAt).toBeInstanceOf(Date);
    expect(state.lastRejectedAt).toBeUndefined();
  });
});
