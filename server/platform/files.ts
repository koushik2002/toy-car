// Object storage (Cloudflare R2) for product images and supplier invoice files.
//
// On Workers the preferred path is an R2 bucket binding. Where only the S3-compatible R2
// credentials are configured (the existing staging secrets), requests are signed with
// aws4fetch instead. Both behave the same for the app.
import { AwsClient } from 'aws4fetch';

export interface StoredFile {
  bytes: Uint8Array;
  contentType: string;
}

export interface FileStore {
  put(
    key: string,
    bytes: Uint8Array,
    options: { contentType: string; cacheControl?: string },
  ): Promise<void>;
  get(key: string): Promise<StoredFile | null>;
  delete(key: string): Promise<void>;
}

/** The subset of the Workers R2Bucket binding used here (Miniflare's proxy fits too). */
export interface R2BucketLike {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array,
    options?: { httpMetadata?: { contentType?: string; cacheControl?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<{
    arrayBuffer(): Promise<ArrayBuffer>;
    httpMetadata?: { contentType?: string };
  } | null>;
  delete(key: string): Promise<void>;
}

export function r2BindingStore(bucket: R2BucketLike): FileStore {
  return {
    async put(key, bytes, options) {
      await bucket.put(key, bytes, {
        httpMetadata: { contentType: options.contentType, cacheControl: options.cacheControl },
      });
    },
    async get(key) {
      const object = await bucket.get(key);
      if (!object) return null;
      return {
        bytes: new Uint8Array(await object.arrayBuffer()),
        contentType: object.httpMetadata?.contentType || 'application/octet-stream',
      };
    },
    async delete(key) {
      await bucket.delete(key);
    },
  };
}

export function r2S3Store(settings: {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}): FileStore {
  const client = new AwsClient({
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
    service: 's3',
    region: 'auto',
  });
  const objectUrl = (key: string) =>
    `${settings.endpoint.replace(/\/$/, '')}/${encodeURIComponent(settings.bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`;
  return {
    async put(key, bytes, options) {
      const response = await client.fetch(objectUrl(key), {
        method: 'PUT',
        body: bytes,
        headers: {
          'Content-Type': options.contentType,
          ...(options.cacheControl ? { 'Cache-Control': options.cacheControl } : {}),
        },
      });
      if (!response.ok) throw new Error(`File storage upload failed (${response.status})`);
    },
    async get(key) {
      const response = await client.fetch(objectUrl(key));
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`File storage read failed (${response.status})`);
      return {
        bytes: new Uint8Array(await response.arrayBuffer()),
        contentType: response.headers.get('Content-Type') || 'application/octet-stream',
      };
    },
    async delete(key) {
      const response = await client.fetch(objectUrl(key), { method: 'DELETE' });
      if (!response.ok && response.status !== 404)
        throw new Error(`File storage delete failed (${response.status})`);
    },
  };
}
