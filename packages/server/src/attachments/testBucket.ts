/**
 * A bucket of its own for one test file, in the local S3 server
 * (deploy/docker-compose.yml, or the CI job's service). Of the environment it
 * reads only the port, never AWS_* or BUCKET_NAME, so it cannot reach a real
 * bucket.
 */

import { randomUUID } from "node:crypto";

import { CreateBucketCommand, DeleteBucketCommand, DeleteObjectCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";

import { bucketStore, type BucketConfig } from "./store.ts";

export const LOCAL_S3: Omit<BucketConfig, "bucket"> = {
  // The CI job sets the port; unset, it is the one of deploy/docker-compose.yml.
  endpoint: `http://127.0.0.1:${process.env.PIER_TEST_S3_PORT ?? "54390"}`,
  // The local server's own region: "auto" is Tigris's.
  region: "us-east-1",
  accessKeyId: "pier-test",
  secretAccessKey: "pier-test-secret",
  pathStyle: true,
};

async function allKeys(client: S3Client, bucket: string): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }));
    keys.push(...(page.Contents ?? []).flatMap((object) => (object.Key === undefined ? [] : [object.Key])));
    token = page.NextContinuationToken;
  } while (token !== undefined);
  return keys.toSorted();
}

/** A new, empty bucket; `drop` removes it with everything in it. */
export async function testBucket(): Promise<{ config: BucketConfig; store: ReturnType<typeof bucketStore>; keys(): Promise<string[]>; drop(): Promise<void> }> {
  const config = { ...LOCAL_S3, bucket: `pier-test-${randomUUID()}` };
  const store = bucketStore(config);
  await store.client.send(new CreateBucketCommand({ Bucket: config.bucket }));
  return {
    config,
    store,
    keys: () => allKeys(store.client, config.bucket),
    async drop() {
      for (const key of await allKeys(store.client, config.bucket)) await store.client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
      await store.client.send(new DeleteBucketCommand({ Bucket: config.bucket }));
      store.client.destroy();
    },
  };
}
