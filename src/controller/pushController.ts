// controller/pushController.ts
import { Request, Response } from 'express';
import crypto from 'crypto';
import { AuthRequest } from '../middleware/auth';
import PushSubscription from '../model/PushSubscription';
import { pushConfigured, runPushReminders, sendToUser, vapidPublicKey } from '../services/pushService';

/** GET /api/push/public-key */
export function getPublicKey(_req: Request, res: Response): void {
  res.json({ success: true, data: { publicKey: pushConfigured() ? vapidPublicKey() : null } });
}

/** POST /api/push/subscribe  { endpoint, keys: { p256dh, auth } } */
export async function subscribe(req: AuthRequest, res: Response): Promise<void> {
  const { endpoint, keys } = req.body || {};
  if (typeof endpoint !== 'string' || !/^https:\/\//.test(endpoint) || !keys?.p256dh || !keys?.auth) {
    res.status(400).json({ success: false, message: 'Invalid push subscription' });
    return;
  }
  await PushSubscription.findOneAndUpdate(
    { endpoint },
    {
      $set: {
        user: req.user!._id,
        keys: { p256dh: String(keys.p256dh), auth: String(keys.auth) },
        userAgent: String(req.headers['user-agent'] || '').slice(0, 400),
      },
    },
    { upsert: true, new: true }
  );
  res.json({ success: true });
}

/** POST /api/push/unsubscribe  { endpoint } */
export async function unsubscribe(req: AuthRequest, res: Response): Promise<void> {
  const endpoint = req.body?.endpoint;
  if (typeof endpoint === 'string') {
    await PushSubscription.deleteOne({ endpoint, user: req.user!._id });
  }
  res.json({ success: true });
}

/** POST /api/push/test — sends a test notification to the caller's devices. */
export async function sendTest(req: AuthRequest, res: Response): Promise<void> {
  const sent = await sendToUser(req.user!._id, {
    title: 'CMS notifications are on',
    body: 'You will be reminded to mark arrival and departure, and when your break time runs out.',
    url: '/me',
    tag: 'cms-test',
  });
  res.json({ success: true, data: { sent } });
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * GET|POST /api/push/tick — runs the reminder check. Call it every minute from a
 * scheduler. Needs `Authorization: Bearer <CRON_SECRET>` (Vercel Cron sends this
 * automatically) or `?key=<CRON_SECRET>` for schedulers that cannot set headers.
 */
export async function tick(req: Request, res: Response): Promise<void> {
  const secret = process.env.CRON_SECRET;
  const given =
    (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || String(req.query.key || '');
  if (!secret || !given || !safeEqual(given, secret)) {
    res.status(401).json({ success: false, message: 'Unauthorized' });
    return;
  }
  const result = await runPushReminders();
  res.json({ success: true, data: result });
}
