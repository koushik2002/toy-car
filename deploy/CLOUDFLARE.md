# Tiny Kars on Cloudflare Containers

The Worker routes staging traffic to a Cloudflare Container that runs the storefront, Fastify API,
and background workers on the same origin. PostgreSQL and R2 are persistent services outside
the container. The staging configuration binds only `staging.tinykars.com`.

1. Enable Containers in the Cloudflare account holding `tinykars.com`. Install a Docker-compatible
   build engine and Wrangler 4.136 or later, then authenticate Wrangler in a private terminal or
   use the account's Workers Builds integration.
2. Create a managed PostgreSQL staging database with TLS. Use its direct or session-pool endpoint
   so the migration advisory lock stays on one session. Create a staging R2 bucket and HTTPS media
   hostname, and a verified Resend sender. Use the names in `server/env.example` to provision the
   Worker secrets and variables. The Worker requires the database URL, stable outbox encryption
   key, Resend credentials and all five R2 settings before the container starts. Protect any
   local configuration files. Use Razorpay sandbox credentials for staging payment tests.
3. From the repository root, run `npx wrangler deploy --config deploy/wrangler.jsonc`. Configure
   runtime secrets on the staging Worker in the Cloudflare dashboard or with Wrangler secret
   commands. The staging hostname returns a service-unavailable response until the required
   bindings are configured and the API is ready. Manage changes to secrets through a container
   restart or rollout so the new process reads them.
4. Confirm `https://staging.tinykars.com/api/health/ready` responds successfully. The API applies
   migrations on startup. Run the super-admin provisioning script from a private terminal with
   the staging API environment and managed database access. Set `PROVISION_ADMIN=1` for
   `npm run admin:provision -- owner@example.com` and use the actual owner's email.
5. Smoke-test R2 upload, login emails, catalogue, payments, seller/event billing and stock
   reconciliation. Staging starts on incoming traffic and lets the container sleep after one
   minute of inactivity. Incoming Razorpay webhooks can start it. Unsent notifications and
   checkout expiry jobs wait for the next wake-up when the container sleeps. Open the staging
   readiness endpoint before testing checkout and during notification retry tests.
6. For production, use a separate Worker and independent database, R2 bucket and provider secrets.
   Use the staging acceptance results, a database restore drill, approved live settlement and
   refund checks, and the client's billing sign-off before changing the apex Pages domain.
   Record the current Pages configuration for rollback. Arrange production background job
   scheduling and verify notification and checkout-expiry timing before cutover.

Cloudflare references: [Containers deployment](https://developers.cloudflare.com/containers/guides/deploy/),
[environment variables and secrets](https://developers.cloudflare.com/containers/examples/env-vars-and-secrets/),
and [Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/).

## Workers Builds dashboard settings

Create a separate Worker named `tiny-kars-staging` and connect `koushik2002/toy-car`.
Set its production branch to `cloudflare-staging`. This branch deploys the staging Worker.
Set the build root to `/deploy`, leave the build command empty and use
`npx --yes wrangler deploy --config wrangler.jsonc` as the deploy command.
The Dockerfile builds the frontend. Disable other branch builds for this Worker if they
are not needed. Set application credentials under the Worker's runtime **Variables & Secrets**.

## Razorpay and WhatsApp acceptance test

Configure these in the staging Worker. The container reads updated values when it starts.

- Razorpay Test Mode: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and a separate
  `RAZORPAY_WEBHOOK_SECRET`. After staging readiness passes, add a Test Mode Razorpay webhook
  for `payment.captured` at `https://staging.tinykars.com/api/webhooks/razorpay`.
- WhatsApp Cloud API: `META_WHATSAPP_TOKEN`, `META_WHATSAPP_PHONE_NUMBER_ID`,
  `META_WHATSAPP_TEMPLATE_NAME` and `META_WHATSAPP_TEMPLATE_LANGUAGE`. Use an approved
  payment-confirmation template with four body variables in this order: customer name,
  order number, total and order URL. Match the exact approved language code. For a Meta
  test sender, authorize the receiving test number in Meta first.

Place an order with a test account and opt in to WhatsApp during checkout. Confirm the
Razorpay test payment is captured, the order changes to paid, and one WhatsApp confirmation
arrives on the test phone with the correct order number, amount and order link. Retry the
same webhook and confirm there is still one confirmation. Repeat with a failed or abandoned
payment and with a successful order that does not opt in. Neither should send a WhatsApp
confirmation. Check Resend inbox delivery separately.

Provider references: [Razorpay webhooks](https://razorpay.com/docs/payments/dashboard/account-settings/webhooks)
and [WhatsApp Business Platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview).
