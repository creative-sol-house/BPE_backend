// model/AttendanceSession.ts
import mongoose, { Document, Schema, Types, Model } from 'mongoose';
import Employee from './employee';
import Holiday from './holiday';

/* ══════════════════════════════════════════════════════════════
   Constants
   ══════════════════════════════════════════════════════════════ */

export const SLOT_INTERVAL_MIN = 30;
export const GRACE_MIN = 5;
/** Fallback daily break allowance when the admin has not assigned a break window. */
export const BREAK_LIMIT_MIN = 60;   // ← was 75

/**
 * Office time zone, as minutes east of UTC. Shift times such as "09:00" are
 * office wall-clock times, so they must be shifted by this offset before they
 * become real instants. Defaults to Pakistan Standard Time (UTC+5, no DST).
 */
export const TZ_OFFSET_MIN = (() => {
  const v = Number(process.env.ATTENDANCE_TZ_OFFSET_MIN);
  return Number.isFinite(v) ? v : 300;
})();

/* ══════════════════════════════════════════════════════════════
   Types
   ══════════════════════════════════════════════════════════════ */

export type CheckInType =
  | 'regular'
  | 'missed'
  | 'break-start'
  | 'break-end'
  | 'break';

export interface IBreakInterval {
  start: Date;
  end: Date | null;
  /** Real measured duration in minutes (may exceed BREAK_LIMIT_MIN). */
  durationMin: number;
  /** True when this break's duration exceeds BREAK_LIMIT_MIN. */
  overLimit?: boolean;
  /** Set when an admin overrides the duration manually. */
  adjustedBy?: Types.ObjectId | null;
  adjustedAt?: Date | null;
  adjustmentNote?: string | null;
  /** Reserved for the future Requests module. */
  adjustmentRequested?: boolean;
  /** Set when an admin entered this break by hand. */
  addedBy?: Types.ObjectId | null;
}

export interface ICheckIn {
  at: Date;
  scheduledFor: Date;
  status: 'done' | 'missed';
  type: CheckInType;
}

export interface IAttendanceSession extends Document {
  _id: Types.ObjectId;

  employee: Types.ObjectId;
  user: Types.ObjectId;
  employeeId: string;
  employeeName: string;
  department: string;

  date: Date;

  scheduledStartAt: Date | null;
  scheduleIntervalMin: number;

  /** Admin-assigned break allowance (minutes) for this day. */
  breakLimitMin: number;
  /** Extra break minutes granted by approved break requests for this day. */
  extraAllowanceMin: number;

  startAt: Date | null;
  endAt: Date | null;
  /** The day was left open and closed at the assigned leaving time. */
  autoClosed: boolean;
  isActive: boolean;

  isWorkingDay: boolean;

  checkIns: ICheckIn[];
  checkInCount: number;
  missedCount: number;

  breaks: IBreakInterval[];
  /** Total break minutes actually used (all slices, uncapped). */
  breakUsedMin: number;
  /** Break minutes used beyond the allowance (base + approved extra). */
  extraBreakMin: number;

  workedMin: number;
  workedHours: number;

  /** Shift outcome, kept in step by services/attendanceDaySync. */
  dayStatus: 'present' | 'late' | 'half_day' | 'absent' | 'holiday' | 'weekend' | null;
  scheduledEndAt: Date | null;
  lateByMin: number;
  earlyArrivalMin: number;
  overtimeMin: number;
  extraTimeMin: number;
  offDayName: string | null;

  isDeleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface SessionMonthlySummary {
  month: string;
  totalWorkedMin: number;
  totalWorkedHours: number;
  totalBreakMin: number;
  daysPresent: number;
  totalMissed: number;
  totalOvertimeMin: number;
  totalEarlyArrivalMin: number;
  totalExtraTimeMin: number;
  lateDays: number;
  halfDays: number;
  days: IAttendanceSession[];
}

export interface IAttendanceSessionModel extends Model<IAttendanceSession> {
  normalizeDate(d: Date | string): Date;
  /** Today's date key (UTC midnight of the office-local calendar day). */
  todayKey(now?: Date): Date;
  startDay(userId: Types.ObjectId | string): Promise<IAttendanceSession>;
  checkIn(userId: Types.ObjectId | string): Promise<IAttendanceSession>;
  startBreak(userId: Types.ObjectId | string): Promise<IAttendanceSession>;
  endBreak(userId: Types.ObjectId | string): Promise<IAttendanceSession>;
  endDay(userId: Types.ObjectId | string): Promise<IAttendanceSession>;
  markMissedCheckIns(userId: Types.ObjectId | string): Promise<void>;
  /** Records missed / excused slots; returns today's session (or null). */
  backfillMissedSlots(userId: Types.ObjectId | string): Promise<IAttendanceSession | null>;
  /** Re-read approved break requests for that day into extraAllowanceMin. */
  syncApprovedBreakMinutes(employeeId: Types.ObjectId | string, date: Date): Promise<void>;
  getMonthlySummary(
    userId: Types.ObjectId | string,
    monthStart: Date
  ): Promise<SessionMonthlySummary>;
  /** Admin-only: enter a break by hand (creates the day's session if needed). */
  addManualBreak(input: {
    employeeId: Types.ObjectId | string;
    date: Date;
    start: Date;
    end: Date;
    admin: Types.ObjectId;
    note?: string;
  }): Promise<IAttendanceSession>;
  /** Admin-only: remove a break. */
  removeBreak(sessionId: Types.ObjectId | string, breakIndex: number): Promise<IAttendanceSession>;
  /** Admin-only: override a specific break's durationMin. */
  adjustBreak(
    userId: Types.ObjectId | string,
    breakIndex: number,
    durationMin: number,
    admin: Types.ObjectId,
    note?: string
  ): Promise<IAttendanceSession>;
}

/* ══════════════════════════════════════════════════════════════
   Helpers
   ══════════════════════════════════════════════════════════════ */

function normalizeDate(d: Date | string): Date {
  const dt = new Date(d);
  return new Date(
    Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate())
  );
}

function isWeekend(d: Date): boolean {
  const dow = d.getUTCDay();
  return dow === 0;   // Sunday only (Saturday = working day)
}

/** Date key for "today" in the office time zone (stored as UTC midnight). */
export function todayKey(now: Date = new Date()): Date {
  return normalizeDate(new Date(now.getTime() + TZ_OFFSET_MIN * 60_000));
}

/** Office wall-clock "HH:mm" on the given day key → real instant. */
export function atTimeOnDate(dateUtcMidnight: Date, hhmm: string): Date {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm || '');
  const hour = m ? Number(m[1]) : 9;
  const min = m ? Number(m[2]) : 0;
  return new Date(
    Date.UTC(
      dateUtcMidnight.getUTCFullYear(),
      dateUtcMidnight.getUTCMonth(),
      dateUtcMidnight.getUTCDate(),
      hour,
      min,
      0,
      0
    ) - TZ_OFFSET_MIN * 60_000
  );
}

function insideAnyBreak(breaks: IBreakInterval[], t: Date, nowMs: number): boolean {
  const ms = t.getTime();
  for (const b of breaks) {
    const s = new Date(b.start).getTime();
    const e = b.end ? new Date(b.end).getTime() : nowMs;
    if (ms > s && ms < e) return true;
  }
  return false;
}

/**
 * A slot needs no marking when the employee was on break at the slot's
 * start. Breaks can be taken any time, in slices.
 */
export function isSlotExcused(
  s: { breaks?: IBreakInterval[] },
  slot: Date,
  nowMs: number
): boolean {
  return insideAnyBreak(s.breaks || [], slot, nowMs);
}

/** Total allowance for the day: base + approved extra. */
export function breakLimitOf(s: { breakLimitMin?: number | null; extraAllowanceMin?: number | null }): number {
  const base = typeof s.breakLimitMin === 'number' && s.breakLimitMin >= 0 ? s.breakLimitMin : BREAK_LIMIT_MIN;
  return base + Math.max(0, s.extraAllowanceMin || 0);
}

/** Break minutes used so far, counting an open break up to now. */
export function liveBreakTotal(s: { breaks?: IBreakInterval[] }, nowMs = Date.now()): number {
  return (s.breaks || []).reduce((sum, b) => {
    if (b.end) return sum + Math.max(0, b.durationMin || 0);
    return sum + Math.max(0, Math.floor((nowMs - new Date(b.start).getTime()) / 60_000));
  }, 0);
}

/** Fill end/duration/overLimit on a break that is being closed. */
function closeBreak(session: IAttendanceSession, b: IBreakInterval, at: Date): void {
  b.end = at;
  b.durationMin = Math.max(
    0,
    Math.round((at.getTime() - new Date(b.start).getTime()) / 60_000)
  );
  const total = session.breaks.reduce(
    (sum, x) => sum + Math.max(0, x === b ? b.durationMin : x.durationMin || 0),
    0
  );
  b.overLimit = total > breakLimitOf(session);
}

/** Sum of approved break-request minutes for one employee on one day. */
async function approvedBreakMinutesFor(
  employeeId: Types.ObjectId | string,
  date: Date
): Promise<number> {
  const { default: EmployeeRequest } = await import('./EmployeeRequest');
  const rows = await EmployeeRequest.find({
    employee: employeeId,
    type: 'break',
    status: 'approved',
    'data.breakDate': date,
  })
    .select('data.breakMinutes data.approvedBreakMinutes')
    .lean();
  return rows.reduce(
    (sum: number, r: any) =>
      sum + Math.max(0, Number(r.data?.approvedBreakMinutes ?? r.data?.breakMinutes ?? 0)),
    0
  );
}

function resolveAllowance(emp: any, user?: any): number {
  const v = emp?.breakAllowanceMin ?? user?.breakAllowanceMin;
  return typeof v === 'number' && v >= 0 ? v : BREAK_LIMIT_MIN;
}

function isSlotRecorded(checkIns: ICheckIn[], slotMs: number): boolean {
  for (const c of checkIns) {
    if (
      (c.type === 'regular' || c.type === 'missed' || c.type === 'break') &&
      new Date(c.scheduledFor).getTime() === slotMs
    ) {
      return true;
    }
  }
  return false;
}

function resolveShiftStart(emp: any): string {
  const ci = typeof emp?.standardCheckIn === 'string' ? emp.standardCheckIn.trim() : '';
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(ci) ? ci : '09:00';
}

/** Keep the daily Attendance row (payroll, register) in step with the tracker. */
async function syncDay(
  session: IAttendanceSession | null,
  opts: { clearDeparture?: boolean } = {}
): Promise<void> {
  if (!session) return;
  try {
    const { syncAttendanceDay } = await import('../services/attendanceDaySync');
    await syncAttendanceDay(session.employee, session.date, opts);
  } catch (err) {
    console.error('attendance day sync failed (non-fatal):', err);
  }
}

/** Recompute break totals, extra break and net worked time. */
export function recomputeBreakTotals(session: IAttendanceSession): void {
  const total = session.breaks.reduce(
    (sum, b) => sum + (b.end ? Math.max(0, b.durationMin || 0) : 0),
    0
  );
  session.breakUsedMin = total;
  session.extraBreakMin = Math.max(0, total - breakLimitOf(session));

  // Net worked time = office time (first login → end of day) − all breaks
  if (session.startAt && session.endAt) {
    const totalMin = Math.max(
      0,
      Math.round(
        (session.endAt.getTime() - session.startAt.getTime()) / 60_000
      )
    );
    session.workedMin = Math.max(0, totalMin - total);
    session.workedHours = Math.round((session.workedMin / 60) * 100) / 100;
  }
}

/* ══════════════════════════════════════════════════════════════
   Sub-schemas
   ══════════════════════════════════════════════════════════════ */

const BreakIntervalSchema = new Schema<IBreakInterval>(
  {
    start: { type: Date, required: true },
    end: { type: Date, default: null },
    durationMin: { type: Number, default: 0, min: 0 },
    overLimit: { type: Boolean, default: false },
    adjustedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    adjustedAt: { type: Date, default: null },
    adjustmentNote: { type: String, default: null, maxlength: 500 },
    adjustmentRequested: { type: Boolean, default: false },
    addedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { _id: false }
);

const CheckInSchema = new Schema<ICheckIn>(
  {
    at: { type: Date, required: true },
    scheduledFor: { type: Date, required: true },
    status: { type: String, enum: ['done', 'missed'], required: true },
    type: {
      type: String,
      enum: ['regular', 'missed', 'break-start', 'break-end', 'break'],
      required: true,
    },
  },
  { _id: false }
);

/* ══════════════════════════════════════════════════════════════
   Session schema
   ══════════════════════════════════════════════════════════════ */

const AttendanceSessionSchema = new Schema<
  IAttendanceSession,
  IAttendanceSessionModel
>(
  {
    employee: { type: Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    employeeId: { type: String, required: true, trim: true },
    employeeName: { type: String, required: true, trim: true },
    department: { type: String, default: '', trim: true },

    date: { type: Date, required: true, index: true },

    scheduledStartAt: { type: Date, default: null },
    scheduleIntervalMin: { type: Number, default: SLOT_INTERVAL_MIN, min: 1 },

    breakLimitMin: { type: Number, default: BREAK_LIMIT_MIN, min: 0 },
    extraAllowanceMin: { type: Number, default: 0, min: 0 },

    startAt: { type: Date, default: null },
    endAt: { type: Date, default: null },
    autoClosed: { type: Boolean, default: false },
    isActive: { type: Boolean, default: false },
    isWorkingDay: { type: Boolean, default: true },

    checkIns: { type: [CheckInSchema], default: [] },
    checkInCount: { type: Number, default: 0, min: 0 },
    missedCount: { type: Number, default: 0, min: 0 },

    breaks: { type: [BreakIntervalSchema], default: [] },
    breakUsedMin: { type: Number, default: 0, min: 0 },
    extraBreakMin: { type: Number, default: 0, min: 0 },

    workedMin: { type: Number, default: 0, min: 0 },
    workedHours: { type: Number, default: 0, min: 0 },

    dayStatus: {
      type: String,
      enum: ['present', 'late', 'half_day', 'absent', 'holiday', 'weekend', null],
      default: null,
    },
    scheduledEndAt: { type: Date, default: null },
    lateByMin: { type: Number, default: 0, min: 0 },
    earlyArrivalMin: { type: Number, default: 0, min: 0 },
    overtimeMin: { type: Number, default: 0, min: 0 },
    extraTimeMin: { type: Number, default: 0, min: 0 },
    offDayName: { type: String, default: null },

    isDeleted: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true, versionKey: false },
    toObject: { virtuals: true, versionKey: false },
  }
);

AttendanceSessionSchema.index({ user: 1, date: 1 }, { unique: true });
AttendanceSessionSchema.index({ employee: 1, date: 1 });
AttendanceSessionSchema.index({ date: -1, isActive: 1 });
AttendanceSessionSchema.index({ employeeId: 1, date: -1 });

/* ══════════════════════════════════════════════════════════════
   STATIC: backfillMissedSlots  (unchanged logic)
   ══════════════════════════════════════════════════════════════ */

AttendanceSessionSchema.statics.backfillMissedSlots = async function (
  userId: Types.ObjectId | string
): Promise<IAttendanceSession | null> {
  const today = todayKey();

  const session = await this.findOne({
    user: userId,
    date: today,
    isDeleted: false,
  });
  if (!session) return null;
  if (!session.isWorkingDay) return session;
  if (!session.scheduledStartAt) return session;
  if (!session.startAt) return session; // day not started (e.g. admin-entered break only)

  const intervalMs =
    (session.scheduleIntervalMin || SLOT_INTERVAL_MIN) * 60_000;
  const graceMs = GRACE_MIN * 60_000;
  const nowMs = Date.now();

  const cutoffMs = session.endAt
    ? Math.min(nowMs, new Date(session.endAt).getTime())
    : nowMs;

  let cursor = new Date(session.scheduledStartAt).getTime();
  let dirty = false;

  const maxSlots = Math.ceil(
    (24 * 60) / (session.scheduleIntervalMin || SLOT_INTERVAL_MIN)
  );

  for (let i = 0; i < maxSlots; i++) {
    const slotMs = cursor;
    const graceCloseMs = slotMs + graceMs;
    if (graceCloseMs > cutoffMs) break;

    if (!isSlotRecorded(session.checkIns, slotMs)) {
      const slotDate = new Date(slotMs);

      if (isSlotExcused(session, slotDate, cutoffMs)) {
        session.checkIns.push({
          at: new Date(slotMs),
          scheduledFor: slotDate,
          status: 'done',
          type: 'break',
        });
      } else {
        session.checkIns.push({
          at: new Date(graceCloseMs),
          scheduledFor: slotDate,
          status: 'missed',
          type: 'missed',
        });
        session.missedCount += 1;
      }
      dirty = true;
    }

    cursor += intervalMs;
  }

  if (dirty) {
    session.markModified('checkIns');
    await session.save();
  }
  return session;
};

AttendanceSessionSchema.statics.syncApprovedBreakMinutes = async function (
  employeeId: Types.ObjectId | string,
  date: Date
): Promise<void> {
  const day = normalizeDate(date);
  const session = await this.findOne({ employee: employeeId, date: day, isDeleted: false });
  if (!session) return; // startDay picks the approval up when the day starts
  session.extraAllowanceMin = await approvedBreakMinutesFor(employeeId, day);
  recomputeBreakTotals(session);
  session.breaks.forEach((b, i) => {
    if (!b.end) return;
    const upTo = session.breaks.slice(0, i + 1).reduce((s, x) => s + (x.durationMin || 0), 0);
    b.overLimit = upTo > breakLimitOf(session);
  });
  session.markModified('breaks');
  await session.save();
};

AttendanceSessionSchema.statics.markMissedCheckIns = async function (
  userId: Types.ObjectId | string
): Promise<void> {
  await this.backfillMissedSlots(userId);
};

/* ══════════════════════════════════════════════════════════════
   STATIC: startDay
   ══════════════════════════════════════════════════════════════ */

AttendanceSessionSchema.statics.startDay = async function (
  userId: Types.ObjectId | string
): Promise<IAttendanceSession> {
  const today = todayKey();

  const emp = await Employee.findOne({ user: userId, isDeleted: false });
  if (!emp) {
    throw Object.assign(new Error('No employee record linked'), { status: 404 });
  }

  // Earlier days left open are closed at the assigned leaving time.
  try {
    const { closeForgottenDays } = await import('../services/attendanceDaySync');
    await closeForgottenDays(emp._id);
  } catch (err) {
    console.error('closeForgottenDays failed (non-fatal):', err);
  }

  // Slots are anchored to the employee's assigned arrival time — never to
  // the moment they logged in / opened the dashboard.
  const scheduledStartAt = atTimeOnDate(today, resolveShiftStart(emp));
  const allowanceMin = resolveAllowance(emp);
  const extraAllowanceMin = await approvedBreakMinutesFor(emp._id, today);

  const holidays = await Holiday.forDate(today);
  const isWorkingDay = !isWeekend(today) && holidays.length === 0;

  let session = await this.findOne({
    user: userId,
    date: today,
    isDeleted: false,
  });

  if (session?.endAt) {
    // Day already ended — auto-start (dashboard load / login) must not
    // reopen it.
    return session;
  }

  if (!session) {
    session = new this({
      employee: emp._id,
      user: emp.user ?? userId,
      employeeId: emp.employeeId,
      employeeName: emp.name,
      department: emp.department ?? '',
      date: today,
      scheduledStartAt,
      scheduleIntervalMin: SLOT_INTERVAL_MIN,
      breakLimitMin: allowanceMin,
      extraAllowanceMin,
      startAt: new Date(),
      isActive: true,
      isWorkingDay,
      checkIns: [],
      breaks: [],
      breakUsedMin: 0,
      extraBreakMin: 0,
      workedMin: 0,
      workedHours: 0,
      checkInCount: 0,
      missedCount: 0,
    });
  } else {
    session.startAt = session.startAt ?? new Date();
    session.isActive = true;
    session.isWorkingDay = isWorkingDay;
    if (!session.scheduleIntervalMin) session.scheduleIntervalMin = SLOT_INTERVAL_MIN;

    // Break allowance always follows the admin's current setting and any
    // approved break requests for today.
    session.breakLimitMin = allowanceMin;
    session.extraAllowanceMin = extraAllowanceMin;

    // Re-sync the slot anchor while nothing has been marked yet today. This
    // picks up admin changes to arrival time and repairs sessions created
    // with the old UTC anchor.
    const marked = session.checkIns.some((c) => c.type === 'regular');
    const anchorChanged =
      !session.scheduledStartAt ||
      new Date(session.scheduledStartAt).getTime() !== scheduledStartAt.getTime();

    if (!marked && anchorChanged) {
      session.scheduledStartAt = scheduledStartAt;
      // Drop auto-generated slot records; backfill rebuilds them below.
      session.checkIns = session.checkIns.filter(
        (c) => c.type !== 'missed' && c.type !== 'break'
      ) as any;
      session.missedCount = 0;
      session.markModified('checkIns');
    }
    recomputeBreakTotals(session);
  }

  await session.save();
  await this.backfillMissedSlots(userId);
  // Back at work: an earlier logout no longer ends the day.
  await syncDay(session, { clearDeparture: true });

  return (await this.findById(session._id))!;
};

/* ══════════════════════════════════════════════════════════════
   STATIC: checkIn
   ══════════════════════════════════════════════════════════════ */

AttendanceSessionSchema.statics.checkIn = async function (
  userId: Types.ObjectId | string
): Promise<IAttendanceSession> {
  const today = todayKey();

  const session = await this.findOne({
    user: userId,
    date: today,
    isDeleted: false,
  });
  if (!session) {
    throw Object.assign(new Error('No active session'), { status: 404 });
  }
  if (!session.isActive || session.endAt) {
    throw Object.assign(new Error('Session is not active'), { status: 409 });
  }
  if (!session.scheduledStartAt) {
    throw Object.assign(new Error('Session has no schedule anchor'), { status: 409 });
  }
  if (session.breaks.some((b) => !b.end)) {
    throw Object.assign(new Error('End your break before marking the session'), { status: 409 });
  }

  await this.backfillMissedSlots(userId);
  const fresh = await this.findById(session._id);
  if (!fresh) {
    throw Object.assign(new Error('Session vanished'), { status: 404 });
  }
  if (!fresh.scheduledStartAt) {
    throw Object.assign(new Error('Session has no schedule anchor'), { status: 409 });
  }
  const anchorMs = new Date(fresh.scheduledStartAt).getTime();

  const intervalMs =
    (fresh.scheduleIntervalMin || SLOT_INTERVAL_MIN) * 60_000;
  const graceMs = GRACE_MIN * 60_000;
  const nowMs = Date.now();

  let cursor = anchorMs;
  let openSlot: Date | null = null;
  const maxSlots = Math.ceil(
    (24 * 60) / (fresh.scheduleIntervalMin || SLOT_INTERVAL_MIN)
  );

  for (let i = 0; i < maxSlots; i++) {
    if (cursor > nowMs) break;
    const graceCloseMs = cursor + graceMs;

    if (nowMs <= graceCloseMs) {
      const slotDate = new Date(cursor);
      const recorded = isSlotRecorded(fresh.checkIns, cursor);
      const excused = isSlotExcused(fresh, slotDate, nowMs);
      if (!recorded && !excused) openSlot = slotDate;
      break;
    }
    cursor += intervalMs;
  }

  if (!openSlot) {
    throw Object.assign(
      new Error('No slot is currently open for check-in'),
      { status: 409 }
    );
  }

  fresh.checkIns.push({
    at: new Date(nowMs),
    scheduledFor: openSlot,
    status: 'done',
    type: 'regular',
  });
  fresh.checkInCount += 1;
  fresh.markModified('checkIns');
  await fresh.save();

  return fresh;
};

/* ══════════════════════════════════════════════════════════════
   STATIC: startBreak
   ══════════════════════════════════════════════════════════════ */

AttendanceSessionSchema.statics.startBreak = async function (
  userId: Types.ObjectId | string
): Promise<IAttendanceSession> {
  const today = todayKey();

  const session = await this.findOne({
    user: userId,
    date: today,
    isDeleted: false,
  });
  if (!session) {
    throw Object.assign(new Error('No active session'), { status: 404 });
  }
  if (!session.isActive || session.endAt) {
    throw Object.assign(new Error('Session is not active'), { status: 409 });
  }
  if (session.breaks.some((b) => !b.end)) {
    throw Object.assign(new Error('Already on break'), { status: 409 });
  }
  // No hard stop at the allowance: breaks can be taken any time, in
  // slices. Anything beyond the allowance is recorded as extra break.
  await this.backfillMissedSlots(userId);

  const fresh = await this.findById(session._id);
  if (!fresh) {
    throw Object.assign(new Error('Session vanished'), { status: 404 });
  }

  const now = new Date();
  fresh.breaks.push({
    start: now,
    end: null,
    durationMin: 0,
    overLimit: false,
    adjustedBy: null,
    adjustedAt: null,
    adjustmentNote: null,
    adjustmentRequested: false,
  });
  fresh.checkIns.push({
    at: now,
    scheduledFor: now,
    status: 'done',
    type: 'break-start',
  });
  fresh.markModified('breaks');
  fresh.markModified('checkIns');
  await fresh.save();

  return fresh;
};

/* ══════════════════════════════════════════════════════════════
   STATIC: endBreak
   ─────────────────────────────────────────────────────────────
   Always closes the open break. Stores the REAL duration on the
   interval, but caps the day-total at BREAK_LIMIT_MIN. Over-limit
   breaks are flagged so the UI can show a warning + "request
   adjustment" CTA.
   ══════════════════════════════════════════════════════════════ */

AttendanceSessionSchema.statics.endBreak = async function (
  userId: Types.ObjectId | string
): Promise<IAttendanceSession> {
  const today = todayKey();

  const session = await this.findOne({
    user: userId,
    date: today,
    isDeleted: false,
  });
  if (!session) {
    throw Object.assign(new Error('No active session'), { status: 404 });
  }

  const openBreak = session.breaks.find((b) => !b.end);
  if (!openBreak) {
    throw Object.assign(new Error('Not on break'), { status: 409 });
  }

  const now = new Date();
  closeBreak(session, openBreak, now);

  session.checkIns.push({
    at: now,
    scheduledFor: now,
    status: 'done',
    type: 'break-end',
  });

  session.markModified('breaks');
  session.markModified('checkIns');

  // Recompute capped total across ALL breaks
  recomputeBreakTotals(session);

  await session.save();
  await this.backfillMissedSlots(userId);

  return (await this.findById(session._id))!;
};

/* ══════════════════════════════════════════════════════════════
   STATIC: endDay
   ══════════════════════════════════════════════════════════════ */

AttendanceSessionSchema.statics.endDay = async function (
  userId: Types.ObjectId | string
): Promise<IAttendanceSession> {
  const today = todayKey();

  const session = await this.findOne({
    user: userId,
    date: today,
    isDeleted: false,
  });
  if (!session) {
    throw Object.assign(new Error('No active session'), { status: 404 });
  }

  await this.backfillMissedSlots(userId);

  const fresh = await this.findById(session._id);
  if (!fresh) {
    throw Object.assign(new Error('Session vanished'), { status: 404 });
  }

  // Close any open break — cap its real duration the same way
  const openBreak = fresh.breaks.find((b) => !b.end);
  if (openBreak) {
    closeBreak(fresh, openBreak, new Date());
    fresh.markModified('breaks');
  }

  const now = new Date();
  fresh.endAt = now;
  fresh.isActive = false;

  recomputeBreakTotals(fresh);

  await fresh.save();
  await syncDay(fresh);
  return (await this.findById(fresh._id)) ?? fresh;
};

/* ══════════════════════════════════════════════════════════════
   STATIC: adjustBreak  (admin override)
   ══════════════════════════════════════════════════════════════ */

AttendanceSessionSchema.statics.addManualBreak = async function (input: {
  employeeId: Types.ObjectId | string;
  date: Date;
  start: Date;
  end: Date;
  admin: Types.ObjectId;
  note?: string;
}): Promise<IAttendanceSession> {
  const day = normalizeDate(input.date);
  const start = new Date(input.start);
  const end = new Date(input.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    throw Object.assign(new Error('Break end must be after its start'), { status: 400 });
  }
  if (end.getTime() - start.getTime() > 12 * 60 * 60_000) {
    throw Object.assign(new Error('A break cannot be longer than 12 hours'), { status: 400 });
  }

  const emp = await Employee.findOne({ _id: input.employeeId, isDeleted: false });
  if (!emp) throw Object.assign(new Error('Employee not found'), { status: 404 });
  if (!emp.user) {
    throw Object.assign(new Error('This employee has no login account, so breaks cannot be tracked'), { status: 400 });
  }

  let session = await this.findOne({ employee: emp._id, date: day, isDeleted: false });
  if (!session) {
    session = new this({
      employee: emp._id,
      user: emp.user,
      employeeId: emp.employeeId,
      employeeName: emp.name,
      department: emp.department ?? '',
      date: day,
      scheduledStartAt: atTimeOnDate(day, resolveShiftStart(emp)),
      scheduleIntervalMin: SLOT_INTERVAL_MIN,
      breakLimitMin: resolveAllowance(emp),
      extraAllowanceMin: await approvedBreakMinutesFor(emp._id, day),
      startAt: null,
      isActive: false,
      checkIns: [],
      breaks: [],
    });
  }

  const overlaps = session.breaks.some((b) => {
    const bs = new Date(b.start).getTime();
    const be = b.end ? new Date(b.end).getTime() : Date.now();
    return start.getTime() < be && end.getTime() > bs;
  });
  if (overlaps) {
    throw Object.assign(new Error('This break overlaps another break on that day'), { status: 400 });
  }

  const b: IBreakInterval = {
    start,
    end,
    durationMin: Math.round((end.getTime() - start.getTime()) / 60_000),
    overLimit: false,
    adjustedBy: null,
    adjustedAt: null,
    adjustmentNote: input.note?.trim() || 'Added by admin',
    adjustmentRequested: false,
    addedBy: input.admin,
  };
  session.breaks.push(b as any);
  session.breaks.sort((x, y) => new Date(x.start).getTime() - new Date(y.start).getTime());
  const added = session.breaks.find((x) => new Date(x.start).getTime() === start.getTime())!;
  added.overLimit =
    session.breaks.reduce((sum, x) => sum + (x.end ? Math.max(0, x.durationMin || 0) : 0), 0) > breakLimitOf(session);
  session.markModified('breaks');
  recomputeBreakTotals(session);
  await session.save();
  await syncDay(session);
  return (await this.findById(session._id)) ?? session;
};

AttendanceSessionSchema.statics.removeBreak = async function (
  sessionId: Types.ObjectId | string,
  breakIndex: number
): Promise<IAttendanceSession> {
  const session = await this.findOne({ _id: sessionId, isDeleted: false });
  if (!session) throw Object.assign(new Error('Session not found'), { status: 404 });
  if (!Number.isInteger(breakIndex) || breakIndex < 0 || breakIndex >= session.breaks.length) {
    throw Object.assign(new Error('Break index out of range'), { status: 400 });
  }
  if (!session.breaks[breakIndex].end) {
    throw Object.assign(new Error('That break is still running'), { status: 400 });
  }
  session.breaks.splice(breakIndex, 1);
  session.markModified('breaks');
  recomputeBreakTotals(session);
  await session.save();
  await syncDay(session);
  return (await this.findById(session._id)) ?? session;
};

AttendanceSessionSchema.statics.adjustBreak = async function (
  userId: Types.ObjectId | string,
  breakIndex: number,
  durationMin: number,
  admin: Types.ObjectId,
  note?: string
): Promise<IAttendanceSession> {
  // Accepts a session _id (any day) or, for older callers, a user id (today).
  const today = todayKey();
  const session =
    (Types.ObjectId.isValid(String(userId))
      ? await this.findOne({ _id: userId, isDeleted: false })
      : null) ??
    (await this.findOne({
      user: userId,
      date: today,
      isDeleted: false,
    }));
  if (!session) {
    throw Object.assign(new Error('Session not found'), { status: 404 });
  }
  if (breakIndex < 0 || breakIndex >= session.breaks.length) {
    throw Object.assign(new Error('Break index out of range'), { status: 400 });
  }
  if (!Number.isFinite(durationMin) || durationMin < 0) {
    throw Object.assign(new Error('durationMin must be >= 0'), { status: 400 });
  }

  const b = session.breaks[breakIndex];
  b.durationMin = Math.round(durationMin);
  b.overLimit = b.durationMin > breakLimitOf(session);
  b.adjustedBy = admin;
  b.adjustedAt = new Date();
  b.adjustmentNote = note ?? null;
  b.adjustmentRequested = false;

  session.markModified('breaks');
  recomputeBreakTotals(session);

  await session.save();
  await syncDay(session);
  return (await this.findById(session._id)) ?? session;
};

/* ══════════════════════════════════════════════════════════════
   STATIC: getMonthlySummary
   ══════════════════════════════════════════════════════════════ */

AttendanceSessionSchema.statics.getMonthlySummary = async function (
  userId: Types.ObjectId | string,
  monthStart: Date
): Promise<SessionMonthlySummary> {
  const y = monthStart.getUTCFullYear();
  const m = monthStart.getUTCMonth();
  const from = new Date(Date.UTC(y, m, 1));
  const to = new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999));

  const days = await this.find({
    user: userId,
    date: { $gte: from, $lte: to },
    isDeleted: false,
  }).sort({ date: 1 });

  const totalWorkedMin = days.reduce((s, d) => s + (d.workedMin || 0), 0);
  const totalBreakMin = days.reduce((s, d) => s + (d.breakUsedMin || 0), 0);
  const totalMissed = days.reduce((s, d) => s + (d.missedCount || 0), 0);
  const daysPresent = days.filter((d) => !!d.startAt).length;
  const sum = (f: (d: IAttendanceSession) => number) => days.reduce((a, d) => a + (f(d) || 0), 0);

  return {
    month: `${y}-${String(m + 1).padStart(2, '0')}`,
    totalWorkedMin,
    totalWorkedHours: Math.round((totalWorkedMin / 60) * 100) / 100,
    totalBreakMin,
    daysPresent,
    totalMissed,
    totalOvertimeMin: sum((d) => d.overtimeMin),
    totalEarlyArrivalMin: sum((d) => d.earlyArrivalMin),
    totalExtraTimeMin: sum((d) => d.extraTimeMin),
    lateDays: days.filter((d) => d.dayStatus === 'late').length,
    halfDays: days.filter((d) => d.dayStatus === 'half_day').length,
    days,
  };
};

AttendanceSessionSchema.statics.normalizeDate = normalizeDate;
AttendanceSessionSchema.statics.todayKey = todayKey;

/* ══════════════════════════════════════════════════════════════
   Export
   ══════════════════════════════════════════════════════════════ */

const AttendanceSession =
  (mongoose.models.AttendanceSession as IAttendanceSessionModel) ||
  mongoose.model<IAttendanceSession, IAttendanceSessionModel>(
    'AttendanceSession',
    AttendanceSessionSchema
  );

export default AttendanceSession;