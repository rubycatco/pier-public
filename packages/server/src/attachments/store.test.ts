import { describe, expect, it } from "vitest";

import { attachmentStoreFromEnv, bucketFromEnv, StorageConfigError } from "./store.ts";

const FLY = {
  BUCKET_NAME: "pier-attachments",
  AWS_ENDPOINT_URL_S3: "https://fly.storage.tigris.dev",
  AWS_ACCESS_KEY_ID: "tid_x",
  AWS_SECRET_ACCESS_KEY: "tsec_y",
};

describe("where attachments are kept", () => {
  it("is the disk unless BUCKET_NAME is set", () => {
    expect(bucketFromEnv({})).toBeUndefined();
    expect(bucketFromEnv({ BUCKET_NAME: " ", AWS_ACCESS_KEY_ID: "x" })).toBeUndefined();
    expect(attachmentStoreFromEnv({}, "/data/attachments").incoming).toBe("/data/attachments/incoming");
  });

  it("is the bucket fly storage create describes, in region auto unless one is named", () => {
    expect(bucketFromEnv(FLY)).toEqual({ bucket: "pier-attachments", endpoint: "https://fly.storage.tigris.dev", region: "auto", accessKeyId: "tid_x", secretAccessKey: "tsec_y" });
    expect(bucketFromEnv({ ...FLY, AWS_REGION: "iad" })?.region).toBe("iad");
  });

  it("is refused when BUCKET_NAME is set without what reaching it takes", () => {
    expect(() => bucketFromEnv({ BUCKET_NAME: "b", AWS_ENDPOINT_URL_S3: "https://e" })).toThrow(
      new StorageConfigError("BUCKET_NAME is set, so attachments go to that bucket, but AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are not set."),
    );
    expect(() => bucketFromEnv({ ...FLY, AWS_ENDPOINT_URL_S3: "" })).toThrow(/but AWS_ENDPOINT_URL_S3 is not set\.$/);
    expect(() => bucketFromEnv({ BUCKET_NAME: "b" })).toThrow(/but AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are not set\.$/);
  });
});
