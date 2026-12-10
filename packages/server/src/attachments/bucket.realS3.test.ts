import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { describeAttachments } from "./attachmentsSuite.ts";
import { bucketStore } from "./store.ts";
import { LOCAL_S3, testBucket } from "./testBucket.ts";

describeAttachments("in a bucket", async () => {
  const bucket = await testBucket();
  const incoming = await mkdtemp(join(tmpdir(), "pier-incoming-"));
  return {
    store: { ...bucket.store, incoming },
    keys: () => bucket.keys(),
    async close() {
      await bucket.drop();
      await rm(incoming, { recursive: true, force: true });
    },
  };
});

describe("a bucket", () => {
  let bucket: Awaited<ReturnType<typeof testBucket>>;
  let root: string;
  beforeAll(async () => {
    bucket = await testBucket();
    root = await mkdtemp(join(tmpdir(), "pier-upload-"));
  });
  afterAll(async () => {
    await bucket.drop();
    await rm(root, { recursive: true, force: true });
  });

  const putFile = async (store: { put(key: string, path: string, size: number): Promise<void> }, key: string, content: string) => {
    const path = join(root, `upload-${key}`);
    await writeFile(path, content);
    await store.put(key, path, Buffer.byteLength(content));
  };

  it("says a file is not there only when the bucket says so; wrong keys or a bucket that is not there are errors", async () => {
    await putFile(bucket.store, "aa-kept", "kept in the bucket");
    expect(await text((await bucket.store.get("aa-kept"))!.body)).toBe("kept in the bucket");
    expect(await bucket.store.get("bb-nowhere")).toBeUndefined();

    const wrongSecret = bucketStore({ ...bucket.config, secretAccessKey: "not-the-secret" });
    const noBucket = bucketStore({ ...LOCAL_S3, bucket: "pier-test-no-such-bucket" });
    const nowhere = bucketStore({ ...bucket.config, endpoint: "http://127.0.0.1:9" });
    for (const wrong of [wrongSecret, noBucket, nowhere]) await expect(wrong.get("aa-kept")).rejects.toThrow();
    for (const wrong of [wrongSecret, nowhere]) await expect(wrong.has("aa-kept")).rejects.toThrow();
    // HEAD cannot tell a missing bucket from a missing object; the upload that follows says which.
    expect(await noBucket.has("aa-kept")).toBe(false);
    await expect(putFile(noBucket, "aa-kept", "kept in the bucket")).rejects.toThrow(/bucket/i);
    for (const wrong of [wrongSecret, noBucket, nowhere]) wrong.client.destroy();
  });
});
