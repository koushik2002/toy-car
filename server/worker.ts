// Cloudflare Workers entry point: the API on D1, the React app from static assets, and the
// background jobs on a once-a-minute Cron Trigger (no containers, no always-on server).
import { createApp } from './app.js';
import { readConfig, type ConfigEnv, type ServerConfig } from './config.js';
import { Db, type D1Like } from './db/d1.js';
import { r2BindingStore, r2S3Store, type FileStore, type R2BucketLike } from './platform/files.js';
import { imagesBindingProcessor, type ImagesBindingLike } from './platform/images.js';
import { runScheduledJobs } from './jobs.js';

export interface Env {
  DB: D1Like;
  /** Static React build (absent in local dev, where Vite serves the app). */
  ASSETS?: { fetch(request: Request): Promise<Response> };
  FILES?: R2BucketLike;
  IMAGES?: ImagesBindingLike;
  [setting: string]: unknown;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

let cached: { app: Awaited<ReturnType<typeof createApp>>; config: ServerConfig; db: Db } | null =
  null;

function settings(env: Env): ConfigEnv {
  const values: ConfigEnv = {};
  for (const [key, value] of Object.entries(env))
    if (typeof value === 'string') values[key] = value;
  values.NODE_ENV ??= 'production';
  return values;
}

function fileStore(env: Env, config: ServerConfig): FileStore | null {
  if (env.FILES) return r2BindingStore(env.FILES);
  if (config.r2Endpoint && config.r2AccessKeyId && config.r2SecretAccessKey && config.r2Bucket)
    return r2S3Store({
      endpoint: config.r2Endpoint,
      accessKeyId: config.r2AccessKeyId,
      secretAccessKey: config.r2SecretAccessKey,
      bucket: config.r2Bucket,
    });
  return null;
}

async function instance(env: Env) {
  // One app per Worker isolate; bindings and settings do not change while it lives.
  if (!cached) {
    const config = readConfig(settings(env));
    const db = new Db(env.DB);
    const app = await createApp(db, config, {
      files: fileStore(env, config),
      images: env.IMAGES ? imagesBindingProcessor(env.IMAGES) : null,
    });
    cached = { app, config, db };
  }
  return cached;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/'))
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    const { app } = await instance(env);
    return app.fetch(request);
  },

  async scheduled(controller: { scheduledTime: number }, env: Env, context: ExecutionContextLike) {
    const { db, config } = await instance(env);
    context.waitUntil(runScheduledJobs(db, config, new Date(controller.scheduledTime)));
  },
};
