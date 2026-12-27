import { DurableObject } from 'cloudflare:workers';
export { default } from '../server/worker.ts';

// The previous staging Worker registered this class. Keep its export while the
// D1 Worker takes over so Cloudflare can retain the old Durable Object namespace.
export class TinyKarsContainer extends DurableObject {
  async fetch() {
    return new globalThis.Response('Retired staging container', { status: 410 });
  }
}
