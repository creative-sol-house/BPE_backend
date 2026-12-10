// cron/pushReminders.ts
// On a long-running server (local dev, a VPS) check reminders every minute.
// On Vercel the process does not stay alive, so an external scheduler calls
// GET /api/push/tick instead (see controller/pushController.ts).
import cron from 'node-cron';
import { pushConfigured, runPushReminders } from '../services/pushService';

export function startPushReminderCron(): void {
  if (process.env.VERCEL || process.env.PUSH_CRON === 'off') return;
  if (!pushConfigured()) {
    console.log('🔕 [push] VAPID keys not set, reminders disabled.');
    return;
  }
  let running = false;
  cron.schedule('* * * * *', async () => {
    if (running) return;
    running = true;
    try {
      const r = await runPushReminders();
      const n = r.sent.arrival + r.sent.departure + r.sent.break;
      if (n) console.log('🔔 [push] reminders sent', r.sent);
    } catch (e) {
      console.error('[push] reminder run failed', e);
    } finally {
      running = false;
    }
  });
  console.log('🔔 [push] reminder cron started (every minute).');
}
