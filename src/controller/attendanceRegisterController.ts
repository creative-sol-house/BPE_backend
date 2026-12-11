// controller/attendanceRegisterController.ts
//
// Date-wise attendance register: one row per employee per day, built from
// the live time-tracker sessions (arrival, breaks, end of day) plus the
// daily Attendance rows (manual marks, leave, WFH) and holidays.
//
// GET /api/attendance-session/register?from=YYYY-MM-DD&to=YYYY-MM-DD
//     &search=&department=&employee=<EMP code or id>
import { Response } from 'express';
import AttendanceSession, {
  breakLimitOf,
  liveBreakTotal,
  todayKey,
  BREAK_LIMIT_MIN,
} from '../model/AttendanceSession';
import Attendance from '../model/attendance';
import Employee from '../model/employee';
import { AuthRequest } from '../middleware/auth';
import { evaluateDay, loadCalendar, LATE_GRACE_MIN, HALF_DAY_RATIO } from '../utils/workRules';
import { defaultDepartureFor } from '../services/attendanceDaySync';
import { loadPermissionWindows } from '../services/permissionWindows';
import { Types } from 'mongoose';

export type RegisterStatus =
  | 'present'
  | 'late'
  | 'half_day'
  | 'absent'
  | 'leave'
  | 'wfh'
  | 'holiday'
  | 'weekend'
  | 'not_in'      // today, not logged in yet
  | 'upcoming';   // future day

const MAX_DAYS = 62;
const DAY_MS = 86_400_000;

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

function parseDay(v: unknown): Date | null {
  const s = String(v ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00.000Z');
  return Number.isNaN(d.getTime()) ? null : d;
}

type RangeResult = { ok: true; from: Date; to: Date; dayCount: number } | { ok: false; message: string };

function parseRange(q: any, today: Date): RangeResult {
  const from = parseDay(q.from) ?? today;
  const to = parseDay(q.to) ?? from;
  if (to < from) return { ok: false, message: 'to must be on or after from' };
  const dayCount = Math.round((to.getTime() - from.getTime()) / DAY_MS) + 1;
  if (dayCount > MAX_DAYS) return { ok: false, message: `Range is limited to ${MAX_DAYS} days` };
  return { ok: true, from, to, dayCount };
}

export async function getAttendanceRegister(req: AuthRequest, res: Response): Promise<void> {
  try {
    if (!req.user) return void res.status(401).json({ success: false, message: 'Not authenticated' });
    if (!req.user.isMainAdmin && !(await req.user.can('attendance', 'view'))) {
      return void res.status(403).json({ success: false, message: 'Admin access required' });
    }
    const today = todayKey();
    const range = parseRange(req.query, today);
    if (!range.ok) return void res.status(400).json({ success: false, message: range.message });

    const empFilter: any = { isDeleted: false };
    if (req.query.department) empFilter.department = String(req.query.department);
    const one = String(req.query.employee ?? '').trim();
    if (one) {
      if (Types.ObjectId.isValid(one)) empFilter._id = one;
      else empFilter.employeeId = one;
    }
    const search = String(req.query.search ?? '').trim();
    if (search) {
      const rx = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
      empFilter.$or = [{ name: rx }, { employeeId: rx }];
    }
    res.json({
      success: true,
      ...(await buildRegister(range.from, range.to, range.dayCount, empFilter, today, { includeInactive: !!one })),
    });
  } catch (err: any) {
    console.error('getAttendanceRegister error:', err);
    res.status(500).json({ success: false, message: err?.message ?? 'Server error' });
  }
}

/** GET /api/attendance-session/me/register — the signed-in employee's own days. */
export async function getMyAttendanceRegister(req: AuthRequest, res: Response): Promise<void> {
  try {
    if (!req.user) return void res.status(401).json({ success: false, message: 'Not authenticated' });
    const today = todayKey();
    const range = parseRange(req.query, today);
    if (!range.ok) return void res.status(400).json({ success: false, message: range.message });
    const result = await buildRegister(
      range.from,
      range.to,
      range.dayCount,
      { user: req.user._id, isDeleted: false },
      today,
      { includeInactive: true }
    );
    res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('getMyAttendanceRegister error:', err);
    res.status(500).json({ success: false, message: err?.message ?? 'Server error' });
  }
}

export async function buildRegister(
  from: Date,
  to: Date,
  dayCount: number,
  empFilter: any,
  today: Date,
  opts: { includeInactive?: boolean } = {}
) {
  {
    const narrow = !!(empFilter.user || empFilter._id || empFilter.employeeId);
    const employees = await Employee.find(empFilter)
      .select('name employeeId department designation user dateOfJoining standardCheckIn standardCheckOut employmentStatus breakAllowanceMin profileImage')
      .sort({ name: 1 })
      .lean();
    // One person (or self view): only fetch their rows.
    const who = narrow ? { employee: { $in: employees.map((e: any) => e._id) } } : {};
    const [sessions, rows, calendar, permissionsOn] = await Promise.all([
      AttendanceSession.find({ date: { $gte: from, $lte: to }, isDeleted: false, ...who }).lean(),
      Attendance.find({ date: { $gte: from, $lte: to }, isDeleted: false, ...who }).lean(),
      loadCalendar(),
      loadPermissionWindows(from, to),
    ]);

    const sessionByKey = new Map<string, any>();
    for (const s of sessions) sessionByKey.set(`${s.employee}|${isoDay(new Date(s.date))}`, s);
    const rowByKey = new Map<string, any>();
    for (const r of rows) rowByKey.set(`${r.employee}|${isoDay(new Date(r.date))}`, r);

    const nowMs = Date.now();
    const out: any[] = [];

    for (let i = 0; i < dayCount; i++) {
      const day = new Date(from.getTime() + i * DAY_MS);
      const dayIso = isoDay(day);
      const offDay = calendar(day);
      const holiday = offDay?.kind === 'holiday' ? offDay : null;
      const weekend = offDay?.kind === 'weekend';
      const isToday = day.getTime() === today.getTime();
      const isFuture = day.getTime() > today.getTime();

      for (const emp of employees as any[]) {
        if (emp.dateOfJoining && new Date(emp.dateOfJoining).getTime() > day.getTime() + DAY_MS - 1) continue;
        const inactive = !['active', 'on_leave'].includes(emp.employmentStatus);

        const key = `${emp._id}|${dayIso}`;
        const s = sessionByKey.get(key);
        const r = rowByKey.get(key);

        // Inactive staff only appear on days they actually have data.
        if (inactive && !opts.includeInactive && !s && !r) continue;

        // In time = when they logged in (the Attendance row). The tracker's
        // day start can be later (it begins when the app is first opened), so
        // it is only used when there is no login record, and never moves the
        // In time later.
        const loginAt = r?.arrivalAt ? new Date(r.arrivalAt) : null;
        const startAt = s?.startAt ? new Date(s.startAt) : null;
        const arrival: Date | null =
          loginAt && startAt ? (loginAt < startAt ? loginAt : startAt) : loginAt ?? startAt;
        let departure: Date | null = s?.endAt ? new Date(s.endAt) : r?.departureAt ? new Date(r.departureAt) : null;
        let departureIsDefault = !!departure && (s?.endAt ? !!s.autoClosed : !!r?.departureIsDefault);
        // Only today can still be running; an earlier day left open shows the
        // assigned leaving time as a default (display only, nothing is saved).
        const active = isToday && !!s && s.isActive && !s.endAt;
        if (!departure && arrival && day.getTime() < today.getTime()) {
          departure = defaultDepartureFor(day, emp, arrival);
          departureIsDefault = true;
        }
        const halfDayLeave: 'first' | 'second' | null =
          r?.status === 'leave' && r?.halfDayLeave ? r.halfDayLeave : null;

        const breakMin = s ? liveBreakTotal(s, nowMs) : r?.breakMin ?? 0;
        const m = evaluateDay({
          day,
          emp,
          arrival,
          departure,
          breakMin,
          offDay: !!offDay,
          live: active,
          nowMs,
          halfDayLeave,
          permissions: permissionsOn(emp._id, day),
        });
        const officeMin = m.officeMin;
        const netWorkMin = m.netWorkMin;
        const allowanceMin = s ? breakLimitOf(s) : emp.breakAllowanceMin ?? BREAK_LIMIT_MIN;
        const extraBreakMin = Math.max(0, breakMin - allowanceMin);
        const onBreak = !!s && (s.breaks || []).some((b: any) => !b.end);
        const scheduled: Date = s?.scheduledStartAt ? new Date(s.scheduledStartAt) : m.scheduledStartAt;

        let status: RegisterStatus;
        if (r && r.source === 'manual') status = r.status;
        else if (r && ['leave', 'wfh'].includes(r.status)) status = r.status;
        else if (halfDayLeave) status = 'leave';
        else if (holiday) status = 'holiday';
        else if (weekend) status = 'weekend';
        else if (arrival) status = m.status === 'absent' ? 'present' : m.status;
        else if (isFuture) status = 'upcoming';
        else if (isToday) status = 'not_in';
        else status = 'absent';

        out.push({
          date: dayIso,
          employee: {
            _id: emp._id,
            name: emp.name,
            employeeId: emp.employeeId,
            department: emp.department ?? '',
            designation: emp.designation ?? '',
            profileImage: emp.profileImage ?? null,
          },
          status,
          holidayName: offDay?.name ?? null,
          workedOnOffDay: !!offDay && !!arrival,
          isPaidLeave: r?.status === 'leave' ? r.isPaid !== false : null,
          scheduledStartAt: scheduled,
          arrivalAt: arrival,
          departureAt: departure,
          departureIsDefault,
          halfDayLeave,
          scheduledEndAt: m.scheduledEndAt,
          lateByMin: m.lateByMin,
          earlyArrivalMin: m.earlyArrivalMin,
          overtimeMin: m.overtimeMin,
          extraTimeMin: m.extraTimeMin,
          isActive: active,
          onBreak,
          officeMin,
          breakMin,
          allowanceMin,
          baseAllowanceMin: s ? breakLimitOf({ breakLimitMin: s.breakLimitMin, extraAllowanceMin: 0 }) : allowanceMin,
          approvedExtraMin: s ? Math.max(0, s.extraAllowanceMin || 0) : 0,
          extraBreakMin,
          netWorkMin,
          checkIns: s?.checkInCount ?? 0,
          missedSessions: s?.missedCount ?? 0,
          breakCount: s?.breaks?.length ?? 0,
          breaks: (s?.breaks ?? []).map((b: any, index: number) => ({
            index,
            start: b.start,
            end: b.end ?? null,
            durationMin: b.end ? b.durationMin || 0 : Math.max(0, Math.floor((nowMs - new Date(b.start).getTime()) / 60_000)),
            manual: !!b.addedBy,
            note: b.adjustmentNote ?? null,
          })),
          sessionId: s?._id ?? null,
          attendanceId: r?._id ?? null,
          source: r?.source ?? (s ? 'tracker' : null),
          notes: r?.notes ?? '',
        });
      }
    }

    // ── Summary (over the whole result; the UI filters client-side) ──
    const count = (st: string) => out.filter((x) => x.status === st).length;
    const worked = out.filter((x) => x.arrivalAt);
    const summary = {
      days: dayCount,
      employees: employees.length,
      records: out.length,
      present: count('present'),
      late: count('late'),
      half_day: count('half_day'),
      absent: count('absent'),
      leave: count('leave'),
      wfh: count('wfh'),
      holiday: count('holiday'),
      weekend: count('weekend'),
      not_in: count('not_in'),
      upcoming: count('upcoming'),
      on_break: out.filter((x) => x.onBreak).length,
      extra_break: out.filter((x) => x.extraBreakMin > 0).length,
      totalOfficeMin: worked.reduce((a, x) => a + x.officeMin, 0),
      totalBreakMin: worked.reduce((a, x) => a + x.breakMin, 0),
      totalExtraBreakMin: worked.reduce((a, x) => a + x.extraBreakMin, 0),
      totalNetWorkMin: worked.reduce((a, x) => a + x.netWorkMin, 0),
      totalOvertimeMin: worked.reduce((a, x) => a + x.overtimeMin, 0),
      totalEarlyArrivalMin: worked.reduce((a, x) => a + x.earlyArrivalMin, 0),
      totalExtraTimeMin: worked.reduce((a, x) => a + x.extraTimeMin, 0),
      extra_time: out.filter((x) => x.extraTimeMin > 0).length,
      unpaid_leave: out.filter((x) => x.isPaidLeave === false).length,
    };

    return {
      data: out,
      meta: {
        from: isoDay(from),
        to: isoDay(to),
        today: isoDay(today),
        summary,
        rules: { lateGraceMin: LATE_GRACE_MIN, halfDayRatio: HALF_DAY_RATIO },
      },
    };
  }
}
