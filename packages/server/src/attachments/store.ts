/**
 * Where attachments' bytes are kept: a directory on disk, or a private S3
 * bucket (Tigris on Fly). Each file is named by its SHA-256, the row's
 * `storage_key`; rows, permissions and downloads do not depend on which.
 *
 * A bucket is used when `BUCKET_NAME` is set, with the variables
 * `fly storage create` sets beside it; otherwise the directory, as on a
 * developer's machine and in the tests.
 */

import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";

import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, S3ServiceException } from "@aws-sdk/client-s3";

/** A kept file, ready to be read. */
export interface StoredFile {
  readonly body: Readable;
  readonly size: number;
}

export interface FileStore {
  /** A directory where an upload's bytes wait while they arrive. */
  readonly incoming: string;
  has(key: string): Promise<boolean>;
  /** Keeps the file at `path` under `key`. The file at `path` may be gone afterwards. */
  put(key: string, path: string, size: number): Promise<void>;
  /** The file, or undefined only when the store says there is none: any other failure is thrown. */
  get(key: string): Promise<StoredFile | undefined>;
  remove(key: string): Promise<void>;
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** Where the disk store keeps `key`: under `root/<first two characters>/<key>`, as the server has always kept files. */
export const pathOnDisk = (root: string, key: string): string => join(root, key.slice(0, 2), key);

export function diskStore(root: string): FileStore {
  const pathOf = (key: string): string => pathOnDisk(root, key);
  const sizeOf = (key: string): Promise<number | undefined> =>
    stat(pathOf(key)).then(
      (found) => found.size,
      (error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      },
    );
  return {
    incoming: join(root, "incoming"),
    has: async (key) => (await sizeOf(key)) !== undefined,
    async put(key, path) {
      await mkdir(join(root, key.slice(0, 2)), { recursive: true });
      await rename(path, pathOf(key));
    },
    async get(key) {
      const handle = await open(pathOf(key), "r").catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      if (handle === undefined) return undefined;
      const { size } = await handle.stat().catch(async (error: unknown) => {
        await handle.close();
        throw error;
      });
      return { body: handle.createReadStream(), size };
    },
    async remove(key) {
      await rm(pathOf(key), { force: true });
    },
  };
}

export interface BucketConfig {
  readonly bucket: string;
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** Addresses the bucket in the path rather than the host name, as local S3 servers need. */
  readonly pathStyle?: boolean;
}

export class StorageConfigError extends Error {}

/** The bucket the environment names, or undefined when `BUCKET_NAME` is not set; refused when it is set without what reaching it takes. */
export function bucketFromEnv(env: NodeJS.ProcessEnv): BucketConfig | undefined {
  const bucket = env.BUCKET_NAME?.trim();
  if (bucket === undefined || bucket === "") return undefined;
  const needed = { AWS_ENDPOINT_URL_S3: env.AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY };
  const missing = Object.entries(needed)
    .filter(([, value]) => value === undefined || value.trim() === "")
    .map(([name]) => name);
  if (missing.length > 0) throw new StorageConfigError(`BUCKET_NAME is set, so attachments go to that bucket, but ${missing.length === 1 ? `${missing[0]} is` : `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)} are`} not set.`);
  return {
    bucket,
    endpoint: needed.AWS_ENDPOINT_URL_S3!.trim(),
    region: env.AWS_REGION?.trim() || "auto",
    accessKeyId: needed.AWS_ACCESS_KEY_ID!.trim(),
    secretAccessKey: needed.AWS_SECRET_ACCESS_KEY!.trim(),
  };
}

/**
 * The bucket said it has no such object. GET says so by name (NoSuchKey), unlike a bucket that is not there
 * (NoSuchBucket), which is not a missing file but a mistake to show. HEAD answers 404 without a body for both:
 * `has` takes either as "no", and the upload that follows fails for a bucket that is not there.
 */
const noSuchKey = (error: unknown): boolean => error instanceof S3ServiceException && error.name === "NoSuchKey";
const headNotFound = (error: unknown): boolean => error instanceof S3ServiceException && (error.name === "NotFound" || error.name === "NoSuchKey");

/** Objects named by their key in one private bucket. */
export function bucketStore(config: BucketConfig): FileStore & { readonly client: S3Client } {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    forcePathStyle: config.pathStyle ?? false,
    // Checksums only where S3 requires them: S3-compatible stores differ in the newer optional ones.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    // A bucket that stops answering fails the request instead of holding it open.
    requestHandler: { connectionTimeout: 5_000, requestTimeout: 30_000 },
  });
  const Bucket = config.bucket;
  return {
    client,
    incoming: join(tmpdir(), "pier-attachments-incoming"),
    async has(key) {
      try {
        await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        return true;
      } catch (error) {
        if (headNotFound(error)) return false;
        throw error;
      }
    },
    async put(key, path, size) {
      await client.send(new PutObjectCommand({ Bucket, Key: key, Body: createReadStream(path), ContentLength: size, ContentType: "application/octet-stream" }));
    },
    async get(key) {
      try {
        const object = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        if (object.Body === undefined || object.ContentLength === undefined) throw new Error(`The bucket answered for ${key} without a body or its length.`);
        return { body: object.Body as Readable, size: object.ContentLength };
      } catch (error) {
        if (noSuchKey(error)) return undefined;
        throw error;
      }
    },
    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },
  };
}

/** Where the server keeps attachments: the bucket the environment names, otherwise `diskRoot`. */
export function attachmentStoreFromEnv(env: NodeJS.ProcessEnv, diskRoot: string): FileStore {
  const bucket = bucketFromEnv(env);
  return bucket === undefined ? diskStore(diskRoot) : bucketStore(bucket);
}
