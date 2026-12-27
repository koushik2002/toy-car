import { DurableObject } from 'cloudflare:workers';

const port = 8080;
const idleTimeout = 120 * 1000;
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
  // Proxies in front of the API: nginx in the container sets X-Forwarded-For from
  // CF-Connecting-IP, so the API trusts exactly one hop.
  'TRUST_PROXY_HOPS',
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
    const image = container.images.base;
    // Deploying a named image does not replace an already-running container.
    if (container.running) {
      const current = await container.inspect();
      if (current?.image && current.image !== image) {
        container.signal(15);
        let drainTimer;
        try {
          await Promise.race([
            container.monitor().catch((error) => console.error('Container stopped', error)),
            new Promise((resolve) => {
              drainTimer = setTimeout(resolve, 8000);
            }),
          ]);
        } finally {
          clearTimeout(drainTimer);
        }
        if (container.running) await container.destroy();
      }
    }
    if (!container.running) {
      const missing = required.filter((key) => !this.env[key]);
      if (missing.length) throw new Error(`Missing Cloudflare bindings: ${missing.join(', ')}`);
      const env = Object.fromEntries(
        [...required, ...optional]
          .filter((key) => this.env[key])
          .map((key) => [key, this.env[key]]),
      );
      container.start({
        image,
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
        const diagnostic = response.headers.get('X-Tiny-Kars-Startup-Failure');
        if (diagnostic) {
          console.error('API startup failure', diagnostic);
          throw new Error('API startup failure: ' + diagnostic);
        }
        if (response.ok) return tcp;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('API startup failure:')) throw error;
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
  async scheduled(_event, env) {
    const response = await env.SHOP.getByName('store').fetch(
      new Request(new URL('/api/health/ready', env.PUBLIC_WEB_URL)),
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error('Scheduled store wake-up failed.');
  },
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
};
