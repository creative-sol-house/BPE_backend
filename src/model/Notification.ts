// model/Notification.ts
// In-app notifications (the bell in the top bar). One row per recipient.
import mongoose, { Schema, Types } from 'mongoose';

export interface INotification {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  kind: string;
  title: string;
  body: string;
  /** Page inside the app that opens when it is clicked. */
  url: string;
  /** The employee request this is about, when there is one. */
  request: Types.ObjectId | null;
  readAt: Date | null;
  createdAt: Date;
}

const NotificationSchema = new Schema<INotification>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, required: true, trim: true, maxlength: 40 },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    body: { type: String, trim: true, maxlength: 500, default: '' },
    url: { type: String, trim: true, maxlength: 300, default: '/me' },
    request: { type: Schema.Types.ObjectId, ref: 'EmployeeRequest', default: null, index: true },
    readAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

NotificationSchema.index({ user: 1, createdAt: -1 });
NotificationSchema.index({ user: 1, readAt: 1 });
// Old notifications clean themselves up after 60 days.
NotificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 24 * 3600 });

export default (mongoose.models.Notification as mongoose.Model<INotification>) ||
  mongoose.model<INotification>('Notification', NotificationSchema);
