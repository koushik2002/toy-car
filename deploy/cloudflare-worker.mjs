import { DurableObject } from 'cloudflare:workers';

const port = 8080;
const idleTimeout = 5 * 60 * 1000;
const required = [
  'DATABASE_URL',
  'OUTBOX_ENCRYPTION_KEY',
  'PUBLIC_WEB_URL',
  'ALLOWED_ORIGINS',
  'RESEND_API_KEY',
  'EMAIL_FROM',
  'MEDIA_PUBLIC_BASE_URL',
  'R2_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET',
];
const optional = [
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET',
  'META_WHATSAPP_TOKEN',
  'META_WHATSAPP_PHONE_NUMBER_ID',
  'META_WHATSAPP_TEMPLATE_NAME',
  'META_WHATSAPP_TEMPLATE_LANGUAGE',
  'META_GRAPH_API_VERSION',
  'TALLY_CONNECTOR_SECRET',
  'PUBLIC_BROWSING',
];

export class TinyKarsContainer extends DurableObject {
  starting;

  async ready() {
    const container = this.ctx.container;
    if (!container.running) {
      const missing = required.filter((key) => !this.env[key]);
      if (missing.length) throw new Error(`Missing Cloudflare bindings: ${missing.join(', ')}`);
      const env = Object.fromEntries(
        [...required, ...optional]
          .filter((key) => this.env[key])
          .map((key) => [key, this.env[key]]),
      );
      container.start({
        image: container.images.base,
        instance: 'basic',
        enableInternet: true,
        env: { ...env, NODE_ENV: 'production', PAYMENT_TEST_MODE: '0' },
      });
    }
    await container.setInactivityTimeout(idleTimeout);
    const tcp = container.getTcpPort(port);
    for (let attempt = 0; attempt < 90; attempt++) {
      try {
        const response = await tcp.fetch('http://container/api/health/ready', {
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (response.ok) return tcp;
      } catch {
        // The Node API may still be applying migrations.
      }
      await scheduler.wait(500);
    }
    throw new Error('Container API did not become ready.');
  }

  async fetch(request) {
    this.starting ??= this.ready().finally(() => {
      this.starting = undefined;
    });
    const tcp = await this.starting;
    const incoming = new URL(request.url);
    const destination = new URL('http://container');
    destination.pathname = incoming.pathname;
    destination.search = incoming.search;
    const forwarded = new Request(destination, request);
    forwarded.headers.delete('host');
    return tcp.fetch(forwarded);
  }
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).origin !== env.PUBLIC_WEB_URL)
      return new Response('Unknown hostname', { status: 421 });
    try {
      return await env.SHOP.getByName('store').fetch(request);
    } catch (error) {
      console.error('Tiny Kars origin unavailable', error);
      return new Response('Tiny Kars is temporarily unavailable.', {
        status: 503,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': '10' },
      });
    }
  },
  async scheduled(_controller, env) {
    const response = await env.SHOP.getByName('store').fetch(
      `${env.PUBLIC_WEB_URL}/api/health/ready`,
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Tiny Kars background service returned ${response.status}`);
  },
};
