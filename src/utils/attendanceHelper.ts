// utils/attendanceHelper.ts
import type { AttendanceStatus } from '../model/attendance';

/* ══════════════════════════════════════════════════════════════
   RULES — single source of truth
   ══════════════════════════════════════════════════════════════ */
export const ATTENDANCE_RULES = {
  /** Shift start — anything after this + GRACE_MINUTES counts as late. */
  LATE_AFTER_HOUR: 9,
  LATE_AFTER_MINUTE: 0,          // ← shift starts at 9:00
  /**
   * Grace window (in minutes) after shift start.
   * Arrival at 9:00–9:10 → present.
   * Arrival at 9:11+      → late.
   */
  GRACE_MINUTES: 10,             // ← NEW
  /** Worked-hours below this → half_day. */
  HALF_DAY_HOURS: 4,
  /** Worked-hours at/above this → full present. */
  FULL_DAY_HOURS: 8,
  /**
   * Weekend days (0 = Sunday, 6 = Saturday).
   * Saturday is now a WORKING day — only Sunday is weekend.
   * (Alternate Saturdays off are handled via the Holiday model's
   *  'alt_saturday' pattern, not here.)
   */
  WEEKEND_DAYS: [0] as number[], // ← was [0, 6]
};

/* ══════════════════════════════════════════════════════════════
   Date helpers — all use UTC to stay consistent with Mongo.
   ══════════════════════════════════════════════════════════════ */

/** Normalize any date-like value to UTC midnight of that day. */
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
   Status derivation
   ══════════════════════════════════════════════════════════════ */

/**
 * Derive status from the day's arrival / departure.
 *
 * Rules (in precedence order):
 *  1. No arrival at all                 → 'absent'
 *  2. Arrival present, but worked hours
 *     below HALF_DAY_HOURS              → 'half_day'
 *       (12:00 → 13:00 = 1h → half_day ✅)
 *  3. Arrival after shiftStart + GRACE  → 'late'
 *       (9:11+ → late, 9:00–9:10 → not late ✅)
 *  4. Otherwise                         → 'present'
 *
 * Note: half_day is checked BEFORE late so a person who shows up
 * late AND leaves early is reported as half_day — the bigger
 * problem. If you'd rather late always win, move the late-check
 * above the half_day-check.
 */
export function deriveStatus(
  date: Date,
  arrival: Date | null | undefined,
  departure: Date | null | undefined
): AttendanceStatus {
  // ── 1. No clock-in at all → absent ─────────────────────────────
  if (!arrival) return 'absent';

  const hrs = computeWorkedHours(arrival, departure);

  // ── 2. Worked less than half a day → half_day ──────────────────
  // Only meaningful once there's a departure to measure against.
  if (departure && hrs > 0 && hrs < ATTENDANCE_RULES.HALF_DAY_HOURS) {
    return 'half_day';
  }

  // ── 3. Late? Compare against shiftStart + grace ────────────────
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

  // ── 4. Present ─────────────────────────────────────────────────
  return 'present';
}