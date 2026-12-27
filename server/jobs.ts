// Background work, run by the Worker's once-a-minute Cron Trigger (it replaces the Node server's
// 5-second timer and hourly maintenance). Each job is independent: one failing does not stop
// the others, and every job is safe to run again (it claims or re-checks its own rows).
import type { ServerConfig } from './config.js';
import type { Db } from './db/d1.js';
import { pruneIdentity, sendPendingEmails } from './notifications/worker.js';
import { sendOrderConfirmations } from './commerce/notification-worker.js';
import { expirePendingCheckouts } from './commerce/checkout.js';
import { runEventClock } from './events/routes.js';

export async function runScheduledJobs(db: Db, config: ServerConfig, now = new Date()) {
  const jobs: [string, () => Promise<unknown>][] = [
    ['email', () => sendPendingEmails(db, config)],
    ['order confirmations', () => sendOrderConfirmations(db, config)],
    ['checkout expiry', () => expirePendingCheckouts(db)],
    // Events go live at their start time and close (unsold pieces back online) at their end.
    ['event clock', () => runEventClock(db)],
  ];
  // Identity clean-up (expired sessions, tokens, throttles) once an hour.
  if (now.getUTCMinutes() === 0) jobs.push(['identity maintenance', () => pruneIdentity(db)]);
  const results = await Promise.allSettled(jobs.map(([, run]) => run()));
  results.forEach((result, index) => {
    if (result.status === 'rejected')
      console.error(
        JSON.stringify({ level: 'error', job: jobs[index][0], msg: String(result.reason) }),
      );
  });
  return results;
}
