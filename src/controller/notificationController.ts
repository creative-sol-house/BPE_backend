// controller/notificationController.ts — the signed-in user's own notifications.
import { Response } from 'express';
import mongoose from 'mongoose';
import Notification from '../model/Notification';
import { AuthRequest } from '../middleware/auth';

/** GET /api/notifications?limit=20 */
export async function listMine(req: AuthRequest, res: Response): Promise<void> {
  const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit ?? '20'), 10) || 20));
  const user = req.user!._id;
  const [data, unread] = await Promise.all([
    Notification.find({ user }).sort({ createdAt: -1 }).limit(limit).lean(),
    Notification.countDocuments({ user, readAt: null }),
  ]);
  res.json({ success: true, data, meta: { unread } });
}

/** POST /api/notifications/:id/read */
export async function markRead(req: AuthRequest, res: Response): Promise<void> {
  const id = String(req.params.id);
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ success: false, message: 'Invalid notification id' });
    return;
  }
  await Notification.updateOne({ _id: id, user: req.user!._id, readAt: null }, { $set: { readAt: new Date() } });
  res.json({ success: true });
}

/** POST /api/notifications/read-all */
export async function markAllRead(req: AuthRequest, res: Response): Promise<void> {
  await Notification.updateMany({ user: req.user!._id, readAt: null }, { $set: { readAt: new Date() } });
  res.json({ success: true });
}
