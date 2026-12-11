// services/attendanceDaySync.ts
//
// Keeps the daily Attendance row (used by payroll, reports and the register)
// in step with the live time tracker session, and stores the shift outcome
// (late, half day, early arrival, overtime) on both.
//
// Rules live in utils/workRules.ts. Rows an admin marked by hand, and leave /
// WFH rows, are never overwritten here.
import { Types } from 'mongoose';
import Attendance from '../model/attendance';
import Employee from '../model/employee';
import AttendanceSession, { liveBreakTotal, recomputeBreakTotals } from '../model/AttendanceSession';
import { loadPermissionWindows } from './permissionWindows';
import { evaluateDay, loadCalendar, shiftWindow, officeDayKey, type ShiftTimes } from '../utils/workRules';

const LOCKED_STATUSES = new Set(['leave', 'wfh']);

export async function syncAttendanceDay(
  employeeId: Types.ObjectId | string,
  day: Date,
  opts: { departureAt?: Date | null; clearDeparture?: boolean; defaultDeparture?: boolean } = {}
): Promise<void> {
  const [emp, session, row, calendar, permissionsOn] = await Promise.all([
    Employee.findOne({ _id: employeeId, isDeleted: false })
      .select('user employeeId name department standardCheckIn standardCheckOut')
      .lean(),
    AttendanceSession.findOne({ employee: employeeId, date: day, isDeleted: false }),
    Attendance.findOne({ employee: employeeId, date: day }),
    loadCalendar(),
    loadPermissionWindows(day, day, employeeId),
  ]);
  if (!emp) return;

  const offDay = calendar(day);
  // A half-day leave row still tracks the worked half (times and metrics),
  // but keeps its 'leave' status.
  const halfLeave: 'first' | 'second' | null =
    row && !row.isDeleted && row.status === 'leave' && row.halfDayLeave ? row.halfDayLeave : null;
  const locked =
    !!row && (row.source === 'manual' || (LOCKED_STATUSES.has(row.status) && !halfLeave) || row.isDeleted);

  // ── Arrival / departure: earliest arrival, tracker end wins ─────────
  const arrivals = [session?.startAt, row?.arrivalAt].filter(Boolean).map((d) => new Date(d as Date));
  const arrival = arrivals.length ? new Date(Math.min(...arrivals.map((d) => d.getTime()))) : null;

  let departure: Date | null = session?.endAt ? new Date(session.endAt) : null;
  let departureIsDefault = !!departure && !!(session as any)?.autoClosed;
  if (!departure) {
    if (opts.clearDeparture) departure = null;
    else if (opts.departureAt) {
      departure = opts.departureAt;
      departureIsDefault = !!opts.defaultDeparture;
    } else {
      departure = row?.departureAt ? new Date(row.departureAt) : null;
      departureIsDefault = !!departure && !!row?.departureIsDefault;
    }
  }

  const breakMin = session ? liveBreakTotal(session) : row?.breakMin ?? 0;
  const m = evaluateDay({
    day,
    emp,
    arrival,
    departure,
    breakMin,
    offDay: !!offDay,
    halfDayLeave: halfLeave,
    permissions: permissionsOn(emp._id, day),
  });

  const dayStatus = offDay ? offDay.kind : arrival ? m.status : 'absent';

  // ── Session: always carries the outcome ─────────────────────────────
  if (session) {
    await AttendanceSession.updateOne(
      { _id: session._id },
      {
        $set: {
          dayStatus: halfLeave && arrival ? 'present' : dayStatus,
          scheduledEndAt: m.scheduledEndAt,
          lateByMin: m.lateByMin,
          earlyArrivalMin: m.earlyArrivalMin,
          overtimeMin: m.overtimeMin,
          extraTimeMin: m.extraTimeMin,
          offDayName: offDay?.name ?? null,
        },
      }
    );
  }

  if (locked || !arrival) return;

  const patch = {
    arrivalAt: arrival,
    departureAt: departure,
    departureIsDefault: !!departure && departureIsDefault,
    workedHours: Math.round((m.netWorkMin / 60) * 100) / 100,
    status: halfLeave ? ('leave' as const) : dayStatus,
    lateByMin: m.lateByMin,
    earlyArrivalMin: m.earlyArrivalMin,
    overtimeMin: m.overtimeMin,
    extraTimeMin: m.extraTimeMin,
    breakMin: m.breakMin,
    netWorkMin: m.netWorkMin,
    source: 'auto' as const,
  };

  if (row) {
    await Attendance.updateOne({ _id: row._id }, { $set: patch });
    return;
  }
  try {
    await Attendance.create({
      employee: emp._id,
      user: emp.user ?? null,
      employeeId: emp.employeeId,
      employeeName: emp.name,
      department: emp.department || '',
      date: day,
      ...patch,
    });
  } catch (e: any) {
    // Another request created it first: update instead.
    if (e?.code === 11000) {
      await Attendance.updateOne(
        { employee: emp._id, date: day, source: { $ne: 'manual' }, status: { $nin: ['leave', 'wfh'] as any } },
        { $set: patch }
      );
    } else throw e;
  }
}

/* ── Forgot to end the day ───────────────────────────────────────────── */

/**
 * Days before this date are never closed automatically (existing records
 * stay exactly as they are; the register only shows a default for them).
 */
export const AUTO_CLOSE_FROM: Date = (() => {
  const raw = String(process.env.ATTENDANCE_AUTO_CLOSE_FROM ?? '2026-12-08').trim();
  const d = new Date(raw + 'T00:00:00.000Z');
  return Number.isNaN(d.getTime()) ? new Date('2026-12-08T00:00:00.000Z') : d;
})();

/** Assigned leaving time for that day (never before the arrival). */
export function defaultDepartureFor(day: Date, emp: ShiftTimes | null | undefined, arrival?: Date | null): Date {
  const { end } = shiftWindow(day, emp);
  return arrival && arrival > end ? new Date(arrival) : end;
}

/**
 * Runs at login / day start. Any earlier day (from AUTO_CLOSE_FROM on) that
 * was started but never ended is closed:
 *  - at the logout time, when the person logged out but did not end the day;
 *  - otherwise at the assigned leaving time, flagged as a default.
 */
export async function closeForgottenDays(employeeId: Types.ObjectId | string): Promise<number> {
  const today = officeDayKey();
  if (AUTO_CLOSE_FROM >= today) return 0;
  const range = { $gte: AUTO_CLOSE_FROM, $lt: today };

  const [emp, sessions, rows] = await Promise.all([
    Employee.findOne({ _id: employeeId, isDeleted: false }).select('standardCheckIn standardCheckOut').lean(),
    AttendanceSession.find({ employee: employeeId, date: range, isDeleted: false, endAt: null, startAt: { $ne: null } }),
    Attendance.find({
      employee: employeeId,
      date: range,
      isDeleted: false,
      source: 'auto',
      arrivalAt: { $ne: null },
      departureAt: null,
    }).lean(),
  ]);
  if (!emp) return 0;

  let closed = 0;
  const done = new Set<string>();
  const rowByDay = new Map(rows.map((r: any) => [new Date(r.date).toISOString(), r]));

  for (const s of sessions) {
    const dayKey = new Date(s.date).toISOString();
    const row: any = rowByDay.get(dayKey) ?? (await Attendance.findOne({ employee: employeeId, date: s.date }).lean());
    const startAt = new Date(s.startAt as Date);
    const arrival = row?.arrivalAt && new Date(row.arrivalAt) < startAt ? new Date(row.arrivalAt) : startAt;
    const loggedOut = row?.departureAt && new Date(row.departureAt) > startAt ? new Date(row.departureAt) : null;
    const end = loggedOut ?? defaultDepartureFor(s.date, emp, arrival);

    for (const b of s.breaks) {
      if (b.end) continue;
      const at = new Date(Math.max(new Date(b.start).getTime(), end.getTime()));
      b.end = at;
      b.durationMin = Math.max(0, Math.round((at.getTime() - new Date(b.start).getTime()) / 60_000));
    }
    s.markModified('breaks');
    s.endAt = end;
    s.isActive = false;
    s.autoClosed = !loggedOut;
    recomputeBreakTotals(s);
    await s.save();
    await syncAttendanceDay(employeeId, s.date);
    done.add(dayKey);
    closed++;
  }

  // Logged in but no time-tracker day at all, and never logged out.
  for (const r of rows as any[]) {
    const dayKey = new Date(r.date).toISOString();
    if (done.has(dayKey)) continue;
    const hasSession = await AttendanceSession.exists({ employee: employeeId, date: r.date, isDeleted: false });
    if (hasSession) continue;
    const day = new Date(r.date);
    await syncAttendanceDay(employeeId, day, {
      departureAt: defaultDepartureFor(day, emp, new Date(r.arrivalAt)),
      defaultDeparture: true,
    });
    closed++;
  }
  return closed;
}
