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
   Status derivation — 10-minute grace for late
   ══════════════════════════════════════════════════════════════ */

/**
 * Precedence:
 *   1. No arrival                     → 'absent'
 *   2. Worked hours < HALF_DAY_HOURS  → 'half_day'
 *   3. Arrival > shiftStart + grace   → 'late'  (9:11+ on a 9:00 shift)
 *   4. Otherwise                      → 'present'
 */
export function deriveStatus(
  date: Date,
  arrival: Date | null | undefined,
  departure: Date | null | undefined
): AttendanceStatus {
  // 1. Nothing clocked in
  if (!arrival) return 'absent';

  const hrs = computeWorkedHours(arrival, departure);

  // 2. Less than half a day → half_day (checked before late so a person
  //    who shows up late AND leaves early is reported as half_day).
  if (departure && hrs > 0 && hrs < ATTENDANCE_RULES.HALF_DAY_HOURS) {
    return 'half_day';
  }

  // 3. Late cutoff = shift start + grace.
  //    Shift 09:00 + 10min → cutoff is 09:10:00.000 UTC.
  //    Arrival > cutoff → late.
  const lateCutoff = new Date(date);
  lateCutoff.setUTCHours(
    ATTENDANCE_RULES.LATE_AFTER_HOUR,
    ATTENDANCE_RULES.LATE_AFTER_MINUTE + ATTENDANCE_RULES.GRACE_MINUTES,
    0,
    0
  );

  if (arrival.getTime() > lateCutoff.getTime()) {
    return 'late';
  }

  // 4. On time
  return 'present';
}

/** Expose the cutoff for UI display ("grace until 9:10"). */
export function getLateCutoff(date: Date): Date {
  const d = new Date(date);
  d.setUTCHours(
    ATTENDANCE_RULES.LATE_AFTER_HOUR,
    ATTENDANCE_RULES.LATE_AFTER_MINUTE + ATTENDANCE_RULES.GRACE_MINUTES,
    0,
    0
  );
  return d;
}