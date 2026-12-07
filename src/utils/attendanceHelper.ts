// utils/attendanceHelper.ts
import type { AttendanceStatus } from '../model/attendance';

/* ══════════════════════════════════════════════════════════════
   RULES — single source of truth
   ══════════════════════════════════════════════════════════════ */
export const ATTENDANCE_RULES = {
  /** Shift start hour (24h UTC). Anything after this + grace = late. */
  LATE_AFTER_HOUR: 9,
  /** Shift start minute. */
  LATE_AFTER_MINUTE: 0,
  /**
   * Grace window (minutes) after shift start.
   * Arrival at 9:00–9:10 → on time (present).
   * Arrival at 9:11+     → late.
   */
  GRACE_MINUTES: 10,
  /** Worked-hours below this → half_day. */
  HALF_DAY_HOURS: 4,
  /** Worked-hours at/above this → full present. */
  FULL_DAY_HOURS: 8,
  /** Weekend days (0=Sun). Saturday is a working day. */
  WEEKEND_DAYS: [0] as number[],
};

/** Office time zone, minutes east of UTC (default Pakistan, UTC+5). */
export const OFFICE_TZ_OFFSET_MIN = (() => {
  const v = Number(process.env.ATTENDANCE_TZ_OFFSET_MIN);
  return Number.isFinite(v) ? v : 300;
})();

/* ══════════════════════════════════════════════════════════════
   Date helpers — all UTC to match Mongo.
   ══════════════════════════════════════════════════════════════ */

/** Normalize to UTC midnight of that day. */
export function normalizeDate(input: Date | string): Date {
  const d = input instanceof Date ? input : new Date(input);
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
  );
}

/** Strict YYYY-MM-DD check. */
export function isValidISODate(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + 'T00:00:00.000Z');
  return !Number.isNaN(d.getTime());
}

/** True when the date falls on a configured weekend day. */
export function isWeekend(date: Date): boolean {
  return ATTENDANCE_RULES.WEEKEND_DAYS.includes(date.getUTCDay());
}

/* ══════════════════════════════════════════════════════════════
   Time helpers
   ══════════════════════════════════════════════════════════════ */

/** Round to 2 decimals of hours: 1h 30m → 1.5 */
export function computeWorkedHours(
  arrival: Date | null | undefined,
  departure: Date | null | undefined
): number {
  if (!arrival || !departure) return 0;
  const ms = departure.getTime() - arrival.getTime();
  if (ms <= 0) return 0;
  return Math.round((ms / 3_600_000) * 100) / 100;
}

/* ══════════════════════════════════════════════════════════════
   Status derivation — per-employee shift, 10-minute grace for late
   ══════════════════════════════════════════════════════════════ */

/**
 * A finished day counts as a half day when less than this share of the
 * shift was spent in the office (leaving around half time).
 */
export const HALF_DAY_RATIO = (() => {
  const v = Number(process.env.ATTENDANCE_HALF_DAY_RATIO);
  return Number.isFinite(v) && v > 0 && v < 1 ? v : 0.6;
})();

export interface ShiftLike {
  standardCheckIn?: string | null;
  standardCheckOut?: string | null;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Office wall-clock "HH:mm" on a day key (UTC midnight) → real instant. */
export function officeClock(day: Date, hhmm: string | null | undefined, fallback: string): Date {
  // Bad or missing shift times fall back instead of breaking the whole day.
  const m = HHMM.exec(String(hhmm ?? '').trim()) || HHMM.exec(fallback) || ['', '09', '00'];
  return new Date(
    Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), Number(m[1]), Number(m[2])) -
      OFFICE_TZ_OFFSET_MIN * 60_000
  );
}

/** Office-local calendar day of an instant, as UTC midnight. */
export function officeDayKey(at: Date = new Date()): Date {
  return normalizeDate(new Date(at.getTime() + OFFICE_TZ_OFFSET_MIN * 60_000));
}

function defaultIn(): string {
  return `${String(ATTENDANCE_RULES.LATE_AFTER_HOUR).padStart(2, '0')}:${String(ATTENDANCE_RULES.LATE_AFTER_MINUTE).padStart(2, '0')}`;
}

/** Scheduled start/end of the employee's shift on that day. */
export function shiftBounds(day: Date, emp?: ShiftLike | null) {
  const start = officeClock(day, emp?.standardCheckIn, defaultIn());
  let end = officeClock(day, emp?.standardCheckOut, '18:00');
  if (end.getTime() <= start.getTime()) end = new Date(end.getTime() + 86_400_000);
  return { start, end, shiftMin: Math.round((end.getTime() - start.getTime()) / 60_000) };
}

/**
 * Precedence:
 *   1. No arrival                                   → 'absent'
 *   2. Day ended with < HALF_DAY_RATIO of the shift  → 'half_day'
 *   3. Arrival > assigned arrival + 10 min          → 'late'
 *   4. Otherwise                                    → 'present'
 *
 * `emp` carries the employee's assigned arrival/leaving times; without it
 * the company default (09:00–18:00) is used.
 */
export function deriveStatus(
  date: Date,
  arrival: Date | null | undefined,
  departure: Date | null | undefined,
  emp?: ShiftLike | null
): AttendanceStatus {
  if (!arrival) return 'absent';

  const { shiftMin } = shiftBounds(date, emp);
  if (departure) {
    const officeMin = (departure.getTime() - arrival.getTime()) / 60_000;
    if (officeMin >= 0 && officeMin < shiftMin * HALF_DAY_RATIO) return 'half_day';
  }

  if (arrival.getTime() > getLateCutoff(date, emp).getTime()) return 'late';
  return 'present';
}

/** Expose the cutoff for UI display ("grace until 9:10"). */
export function getLateCutoff(date: Date, emp?: ShiftLike | null): Date {
  const { start } = shiftBounds(date, emp);
  return new Date(start.getTime() + ATTENDANCE_RULES.GRACE_MINUTES * 60_000);
}
