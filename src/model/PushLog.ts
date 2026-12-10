// model/PushLog.ts
// Remembers which reminders were already sent, so each one goes out once.
import mongoose, { Schema, Types } from 'mongoose';

export interface IPushLog {
  _id: Types.ObjectId;
  key: string;
  user: Types.ObjectId;
  kind: string;
  createdAt: Date;
}

const PushLogSchema = new Schema<IPushLog>(
  {
    key: { type: String, required: true, unique: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// Old markers are only needed for a few days.
PushLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 });

export default mongoose.models.PushLog || mongoose.model<IPushLog>('PushLog', PushLogSchema);
