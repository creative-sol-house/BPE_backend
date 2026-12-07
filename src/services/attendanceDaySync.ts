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
import AttendanceSession, { liveBreakTotal } from '../model/AttendanceSession';
import { evaluateDay, loadCalendar } from '../utils/workRules';

const LOCKED_STATUSES = new Set(['leave', 'wfh']);

export async function syncAttendanceDay(
  employeeId: Types.ObjectId | string,
  day: Date,
  opts: { departureAt?: Date | null; clearDeparture?: boolean } = {}
): Promise<void> {
  const [emp, session, row, calendar] = await Promise.all([
    Employee.findOne({ _id: employeeId, isDeleted: false })
      .select('user employeeId name department standardCheckIn standardCheckOut')
      .lean(),
    AttendanceSession.findOne({ employee: employeeId, date: day, isDeleted: false }),
    Attendance.findOne({ employee: employeeId, date: day }),
    loadCalendar(),
  ]);
  if (!emp) return;

  const offDay = calendar(day);
  const locked = !!row && (row.source === 'manual' || LOCKED_STATUSES.has(row.status) || row.isDeleted);

  // ── Arrival / departure: earliest arrival, tracker end wins ─────────
  const arrivals = [session?.startAt, row?.arrivalAt].filter(Boolean).map((d) => new Date(d as Date));
  const arrival = arrivals.length ? new Date(Math.min(...arrivals.map((d) => d.getTime()))) : null;

  let departure: Date | null = session?.endAt ? new Date(session.endAt) : null;
  if (!departure) {
    if (opts.clearDeparture) departure = null;
    else if (opts.departureAt) departure = opts.departureAt;
    else departure = row?.departureAt ? new Date(row.departureAt) : null;
  }

  const breakMin = session ? liveBreakTotal(session) : row?.breakMin ?? 0;
  const m = evaluateDay({ day, emp, arrival, departure, breakMin, offDay: !!offDay });

  const dayStatus = offDay ? offDay.kind : arrival ? m.status : 'absent';

  // ── Session: always carries the outcome ─────────────────────────────
  if (session) {
    await AttendanceSession.updateOne(
      { _id: session._id },
      {
        $set: {
          dayStatus,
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
    workedHours: Math.round((m.netWorkMin / 60) * 100) / 100,
    status: dayStatus,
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
