// model/holiday.ts
import mongoose, { Document, Schema, Model } from 'mongoose';

export type HolidayPattern =
  | 'once'
  | 'weekly'
  | 'biweekly'
  | 'monthly'
  | 'yearly'
  | 'alt_saturday';   // ← every other Saturday from anchorDate is OFF

export const HOLIDAY_PATTERNS: HolidayPattern[] = [
  'once',
  'weekly',
  'biweekly',
  'monthly',
  'yearly',
  'alt_saturday',
];

export interface IHoliday extends Document {
  _id: mongoose.Types.ObjectId;

  name: string;
  description?: string;

  pattern: HolidayPattern;

  /** For 'once' — the exact date (midnight UTC). */
  date?: Date;

  /** For weekly / biweekly — weekday 0-6 (0=Sun). */
  weekday?: number;

  /**
   * For 'biweekly'  — anchor date so we can compute the 2-week cycle.
   * For 'alt_saturday' — anchor must be a Saturday that is an OFF day.
   *   Every 14 days from this anchor is also OFF.
   */
  anchorDate?: Date;

  /** For monthly — day of month (1-31). */
  dayOfMonth?: number;

  /** For yearly — month (1-12) and day (1-31). */
  month?: number;
  day?: number;

  isActive: boolean;
  isDeleted: boolean;

  createdBy: mongoose.Types.ObjectId;

  createdAt: Date;
  updatedAt: Date;
}

export interface IHolidayModel extends Model<IHoliday> {
  matchesDate(holiday: IHoliday, date: Date): boolean;
  forDate(date: Date): Promise<IHoliday[]>;
  /** Active holiday rules, cached in memory for a minute. */
  activeRules(): Promise<IHoliday[]>;
  clearRuleCache(): void;
}

const holidaySchema = new Schema<IHoliday, IHolidayModel>(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 500 },

    pattern: {
      type: String,
      enum: HOLIDAY_PATTERNS,
      required: true,
    },

    date: { type: Date },
    weekday: { type: Number, min: 0, max: 6 },
    anchorDate: { type: Date },
    dayOfMonth: { type: Number, min: 1, max: 31 },
    month: { type: Number, min: 1, max: 12 },
    day: { type: Number, min: 1, max: 31 },

    isActive: { type: Boolean, default: true },
    isDeleted: { type: Boolean, default: false, index: true },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

holidaySchema.index({ isDeleted: 1, isActive: 1 });
holidaySchema.index({ pattern: 1 });

holidaySchema.statics.matchesDate = function (
  holiday: IHoliday,
  date: Date
): boolean {
  if (!holiday.isActive || holiday.isDeleted) return false;

  const d = new Date(date);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1; // 1-12
  const day = d.getUTCDate();
  const dow = d.getUTCDay(); // 0-6

  switch (holiday.pattern) {
    case 'once': {
      if (!holiday.date) return false;
      const hd = new Date(holiday.date);
      return (
        hd.getUTCFullYear() === y &&
        hd.getUTCMonth() + 1 === m &&
        hd.getUTCDate() === day
      );
    }

    case 'weekly':
      return holiday.weekday === dow;

    case 'biweekly': {
      if (holiday.weekday !== dow) return false;
      if (!holiday.anchorDate) return false;
      const anchor = new Date(holiday.anchorDate);
      anchor.setUTCHours(0, 0, 0, 0);
      const target = new Date(d);
      target.setUTCHours(0, 0, 0, 0);
      const diffDays = Math.round(
        (target.getTime() - anchor.getTime()) / 86_400_000
      );
      if (diffDays < 0) return false;
      return diffDays % 14 === 0;
    }

    case 'monthly':
      return holiday.dayOfMonth === day;

    case 'yearly':
      return holiday.month === m && holiday.day === day;

    case 'alt_saturday': {
      // Must be a Saturday.
      if (dow !== 6) return false;
      if (!holiday.anchorDate) return false;

      const anchor = new Date(holiday.anchorDate);
      anchor.setUTCHours(0, 0, 0, 0);

      // Anchor itself must be a Saturday — otherwise no match.
      if (anchor.getUTCDay() !== 6) return false;

      const target = new Date(d);
      target.setUTCHours(0, 0, 0, 0);

      const diffDays = Math.round(
        (target.getTime() - anchor.getTime()) / 86_400_000
      );

      // Rolling two-week cycle in both directions from the anchor, so it
      // never depends on calendar months: off, on, off, on…
      return ((diffDays % 14) + 14) % 14 === 0;
    }

    default:
      return false;
  }
};

// Holiday rules change rarely but are read on every login, dashboard load and
// attendance screen, so keep the active list in memory for a short while.
const RULE_CACHE_MS = 60_000;
let ruleCache: { at: number; rows: IHoliday[] } | null = null;

holidaySchema.statics.activeRules = async function (): Promise<IHoliday[]> {
  if (ruleCache && Date.now() - ruleCache.at < RULE_CACHE_MS) return ruleCache.rows;
  const rows = await this.find({ isDeleted: false, isActive: true });
  ruleCache = { at: Date.now(), rows };
  return rows;
};

holidaySchema.statics.clearRuleCache = function (): void {
  ruleCache = null;
};

holidaySchema.post('save', () => { ruleCache = null; });
holidaySchema.post('findOneAndUpdate', () => { ruleCache = null; });
holidaySchema.post('updateOne', () => { ruleCache = null; });
holidaySchema.post('deleteOne', () => { ruleCache = null; });

holidaySchema.statics.forDate = async function (
  date: Date
): Promise<IHoliday[]> {
  const all = await (this as IHolidayModel).activeRules();
  return all.filter((h) => (this as IHolidayModel).matchesDate(h, date));
};

const Holiday =
  (mongoose.models.Holiday as IHolidayModel) ||
  mongoose.model<IHoliday, IHolidayModel>('Holiday', holidaySchema);

export default Holiday;