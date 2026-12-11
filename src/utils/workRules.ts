// utils/workRules.ts
//
// One place for the company's working-day and shift rules, used by the
// attendance tracker, the register, leave requests and payroll.
//
//   • Weekly off: Sunday (ATTENDANCE_RULES.WEEKEND_DAYS).
//   • Alternate Saturdays and every other off day come from Holiday rules
//     (pattern 'alt_saturday' is a rolling 14-day cycle from its anchor).
//   • Late:      arrival later than the assigned arrival time + 10 minutes.
//   • Half day:  the day ended with less than HALF_DAY_RATIO of the shift
//                spent in the office (e.g. leaving around half time).
//   • Extra time: minutes before the assigned arrival (early arrival) plus
//                minutes after the assigned leaving time (overtime). On an
//                off day every worked minute is extra time.
import Holiday from '../model/holiday';
import {
  ATTENDANCE_RULES,
  HALF_DAY_RATIO,
  officeClock,
  officeDayKey,
  shiftBounds,
} from './attendanceHelper';

export { HALF_DAY_RATIO, officeDayKey };
export const LATE_GRACE_MIN = ATTENDANCE_RULES.GRACE_MINUTES;

export type OffDay = { kind: 'weekend' | 'holiday'; name: string };

export interface ShiftTimes {
  standardCheckIn?: string | null;
  standardCheckOut?: string | null;
}

export const officeTime = (day: Date, hhmm: string | null | undefined, fallback = '09:00') =>
  officeClock(day, hhmm, fallback);

export const shiftWindow = (day: Date, emp?: ShiftTimes | null) => shiftBounds(day, emp);

/* ── Calendar ─────────────────────────────────────────────────────────── */

export function isWeeklyOff(day: Date): boolean {
  return ATTENDANCE_RULES.WEEKEND_DAYS.includes(day.getUTCDay());
}

/**
 * Loads holiday rules once (cached) and returns a resolver for any day.
 * Holidays win over the weekly off so the name shows up.
 */
export async function loadCalendar(): Promise<(day: Date) => OffDay | null> {
  let rules: any[] = [];
  try {
    rules = await Holiday.activeRules();
  } catch {
    rules = [];
  }
  return (day: Date) => {
    const h = rules.find((r) => Holiday.matchesDate(r, day));
    if (h) return { kind: 'holiday', name: h.name || 'Holiday' };
    if (isWeeklyOff(day)) return { kind: 'weekend', name: 'Weekly off' };
    return null;
  };
}

export async function offDayFor(day: Date): Promise<OffDay | null> {
  return (await loadCalendar())(day);
}

/* ── Day evaluation ───────────────────────────────────────────────────── */

export type DayStatus = 'present' | 'late' | 'half_day' | 'absent';

export interface DayMetrics {
  status: DayStatus;
  scheduledStartAt: Date;
  scheduledEndAt: Date;
  shiftMin: number;
  officeMin: number;
  breakMin: number;
  netWorkMin: number;
  lateByMin: number;
  isLate: boolean;
  earlyArrivalMin: number;
  overtimeMin: number;
  extraTimeMin: number;
  isHalfDay: boolean;
}

const mins = (ms: number) => Math.max(0, Math.round(ms / 60_000));

export function evaluateDay(input: {
  day: Date;
  emp?: ShiftTimes | null;
  arrival?: Date | null;
  departure?: Date | null;
  breakMin?: number;
  offDay?: boolean;
  /** Count time up to now when the day is still open. */
  live?: boolean;
  nowMs?: number;
  /** Approved half-day leave: that half is not expected at work. */
  halfDayLeave?: 'first' | 'second' | null;
  /** Approved permission hours ("HH:mm"): excused at the start or end of the shift. */
  permissions?: { from: string; to: string }[];
}): DayMetrics {
  const full = shiftWindow(input.day, input.emp);
  let { start, end, shiftMin } = full;
  if (input.halfDayLeave) {
    const mid = new Date(Math.round((start.getTime() + end.getTime()) / 2));
    if (input.halfDayLeave === 'first') start = mid;
    else end = mid;
    shiftMin = Math.max(0, Math.round((end.getTime() - start.getTime()) / 60_000));
  }
  // Extra time is still measured against the real shift, not the excused one.
  const extraBefore = start;
  const extraAfter = end;
  if (input.permissions?.length) {
    const grace = LATE_GRACE_MIN * 60_000;
    for (const p of [...input.permissions].sort((a, b) => a.from.localeCompare(b.from))) {
      const from = officeClock(input.day, p.from, '09:00');
      const to = officeClock(input.day, p.to, '18:00');
      if (to <= start || from >= end) continue;
      if (from.getTime() <= start.getTime() + grace) start = to < end ? to : end;
      else if (to.getTime() >= end.getTime() - grace) end = from;
    }
    shiftMin = Math.max(0, Math.round((end.getTime() - start.getTime()) / 60_000));
  }
  const base: DayMetrics = {
    status: 'absent',
    scheduledStartAt: start,
    scheduledEndAt: end,
    shiftMin,
    officeMin: 0,
    breakMin: Math.max(0, input.breakMin || 0),
    netWorkMin: 0,
    lateByMin: 0,
    isLate: false,
    earlyArrivalMin: 0,
    overtimeMin: 0,
    extraTimeMin: 0,
    isHalfDay: false,
  };
  const arrival = input.arrival ? new Date(input.arrival) : null;
  if (!arrival) return base;

  const nowMs = input.nowMs ?? Date.now();
  const endMs = input.departure
    ? new Date(input.departure).getTime()
    : input.live
      ? nowMs
      : null;

  const officeMin = endMs ? mins(endMs - arrival.getTime()) : 0;
  const netWorkMin = Math.max(0, officeMin - base.breakMin);

  if (input.offDay) {
    // Any work on an off day is extra time.
    return { ...base, status: 'present', officeMin, netWorkMin, overtimeMin: netWorkMin, extraTimeMin: netWorkMin };
  }

  const lateByMin = mins(arrival.getTime() - start.getTime());
  const isLate = arrival.getTime() > start.getTime() + LATE_GRACE_MIN * 60_000;
  const earlyArrivalMin = mins(extraBefore.getTime() - arrival.getTime());
  const overtimeMin = endMs ? mins(endMs - Math.max(extraAfter.getTime(), arrival.getTime())) : 0;
  // A half-day leave already covers the other half: no half-day penalty.
  const isHalfDay = !input.halfDayLeave && !!input.departure && officeMin < shiftMin * HALF_DAY_RATIO;

  return {
    ...base,
    status: isHalfDay ? 'half_day' : isLate ? 'late' : 'present',
    officeMin,
    netWorkMin,
    lateByMin: isLate ? lateByMin : 0,
    isLate,
    earlyArrivalMin,
    overtimeMin,
    extraTimeMin: earlyArrivalMin + overtimeMin,
    isHalfDay,
  };
}
