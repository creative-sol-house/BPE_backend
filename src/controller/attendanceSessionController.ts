// controller/attendanceSessionController.ts
import { Response } from 'express';
import AttendanceSession, {
  SLOT_INTERVAL_MIN,
  GRACE_MIN,
  BREAK_LIMIT_MIN,
  breakLimitOf,
  liveBreakTotal,
  isSlotExcused,
  atTimeOnDate,
} from '../model/AttendanceSession';
import Employee from '../model/employee';
import { AuthRequest } from '../middleware/auth';

/* ══════════════════════════════════════════════════════════════
   HELPERS
   ══════════════════════════════════════════════════════════════ */

async function resolveMyEmployee(userId: any) {
  return Employee.findOne({ user: userId, isDeleted: false });
}

async function requireAdmin(req: AuthRequest): Promise<boolean> {
  if (!req.user) throw Object.assign(new Error('Not authenticated'), { status: 401 });
  if (req.user.isMainAdmin) return true;
  const ok = await req.user.can('attendance', 'view');
  if (!ok) throw Object.assign(new Error('Admin access required'), { status: 403 });
  return true;
}

function fail(res: Response, err: any) {
  const status = err?.status ?? 500;
  if (status >= 500) console.error('attendanceSession error:', err);
  res.status(status).json({ success: false, message: err?.message ?? 'Server error' });
}

function computeNextSlot(session: any): Date | null {
  if (!session?.scheduledStartAt) return null;

  const intervalMs = (session.scheduleIntervalMin || SLOT_INTERVAL_MIN) * 60_000;
  const graceMs = GRACE_MIN * 60_000;
  const nowMs = Date.now();

  const recorded = new Set<number>(
    (session.checkIns || [])
      .filter(
        (c: any) =>
          c.type === 'regular' || c.type === 'missed' || c.type === 'break'
      )
      .map((c: any) => new Date(c.scheduledFor).getTime())
  );


  let cursor = new Date(session.scheduledStartAt).getTime();
  for (let i = 0; i < 24 * 60; i++) {
    const slotMs = cursor;
    const slotDate = new Date(slotMs);
    const graceCloseMs = slotMs + graceMs;

    if (recorded.has(slotMs)) { cursor += intervalMs; continue; }
    if (isSlotExcused(session, slotDate, nowMs)) { cursor += intervalMs; continue; }
    if (graceCloseMs <= nowMs) { cursor += intervalMs; continue; }
    return slotDate;
  }
  return null;
}

/** Add derived flags to break list for UI. */
function decorateBreaks(session: any) {
  const limit = breakLimitOf(session || {});
  const breaks = (session?.breaks || []).map((b: any, idx: number) => ({
    ...(typeof b.toObject === 'function' ? b.toObject() : b),
    index: idx,
    isOpen: !b.end,
    overLimit:
      typeof b.overLimit === 'boolean'
        ? b.overLimit
        : (b.durationMin || 0) > limit,
  }));

  const realTotal = breaks.reduce(
    (s: number, b: any) => s + (b.durationMin || 0),
    0
  );
  const cappedTotal = Math.min(limit, realTotal);
  const needsAdjustment =
    breaks.some((b: any) => b.overLimit) ||
    realTotal > limit;

  return { breaks, realTotal, cappedTotal, needsAdjustment };
}

/* ══════════════════════════════════════════════════════════════
   SELF-SERVICE
   ══════════════════════════════════════════════════════════════ */

export async function startMyDay(req: AuthRequest, res: Response): Promise<void> {
  try {
    if (!req.user) return void res.status(401).json({ success: false, message: 'Not authenticated' });

    const emp = await resolveMyEmployee(req.user._id);
    if (!emp) return void res.status(404).json({ success: false, message: 'No employee record linked' });

    const session = await AttendanceSession.startDay(req.user._id);

    res.json({
      success: true,
      message: 'Day started',
      data: session,
      meta: {
        scheduleIntervalMin: session.scheduleIntervalMin || SLOT_INTERVAL_MIN,
        graceMin: GRACE_MIN,
        breakLimitMin: breakLimitOf(session),
        extraAllowanceMin: session.extraAllowanceMin ?? 0,
        scheduledStartAt: session.scheduledStartAt,
        nextSlotAt: computeNextSlot(session),
      },
    });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function checkIn(req: AuthRequest, res: Response): Promise<void> {
  try {
    if (!req.user) return void res.status(401).json({ success: false, message: 'Not authenticated' });

    const emp = await resolveMyEmployee(req.user._id);
    if (!emp) return void res.status(404).json({ success: false, message: 'No employee record linked' });

    const session = await AttendanceSession.checkIn(req.user._id);

    const lastDone =
      [...session.checkIns]
        .filter((c) => c.type === 'regular' && c.status === 'done')
        .sort((a, b) => b.at.getTime() - a.at.getTime())[0] ?? null;

    res.json({
      success: true,
      message: 'Checked in',
      data: {
        checkInCount: session.checkInCount,
        missedCount: session.missedCount,
        lastCheckIn: lastDone,
        nextSlotAt: computeNextSlot(session),
      },
    });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function startBreak(req: AuthRequest, res: Response): Promise<void> {
  try {
    if (!req.user) return void res.status(401).json({ success: false, message: 'Not authenticated' });

    const emp = await resolveMyEmployee(req.user._id);
    if (!emp) return void res.status(404).json({ success: false, message: 'No employee record linked' });

    const session = await AttendanceSession.startBreak(req.user._id);
    const decorated = decorateBreaks(session);

    res.json({
      success: true,
      message: 'Break started',
      data: {
        breakUsedMin: session.breakUsedMin,
        breakLimitMin: breakLimitOf(session),
        remainingBreakMin: Math.max(0, breakLimitOf(session) - session.breakUsedMin),
        activeBreak: session.breaks.find((b) => !b.end) ?? null,
        breaks: decorated.breaks,
        realBreakTotalMin: decorated.realTotal,
        needsAdjustment: decorated.needsAdjustment,
        breakStartMarker:
          session.checkIns.find(
            (c) =>
              c.type === 'break-start' &&
              (!session.breaks.find((b) => !b.end) ||
                c.at.getTime() ===
                  new Date(
                    session.breaks.find((b) => !b.end)!.start
                  ).getTime())
          ) ?? null,
        nextSlotAt: computeNextSlot(session),
      },
    });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function endBreak(req: AuthRequest, res: Response): Promise<void> {
  try {
    if (!req.user) return void res.status(401).json({ success: false, message: 'Not authenticated' });

    const emp = await resolveMyEmployee(req.user._id);
    if (!emp) return void res.status(404).json({ success: false, message: 'No employee record linked' });

    const session = await AttendanceSession.endBreak(req.user._id);
    const decorated = decorateBreaks(session);

    const breakEndMarker =
      [...session.checkIns]
        .filter((c) => c.type === 'break-end')
        .sort((a, b) => b.at.getTime() - a.at.getTime())[0] ?? null;

    const lastBreak = session.breaks[session.breaks.length - 1];

    res.json({
      success: true,
      message: 'Break ended',
      data: {
        breakUsedMin: session.breakUsedMin,          // total used (all slices)
        extraBreakMin: session.extraBreakMin ?? 0,
        breakLimitMin: breakLimitOf(session),
        remainingBreakMin: Math.max(0, breakLimitOf(session) - session.breakUsedMin),
        realBreakTotalMin: decorated.realTotal,      // uncapped sum
        breaks: decorated.breaks,
        lastBreak: lastBreak
          ? {
              start: lastBreak.start,
              end: lastBreak.end,
              durationMin: lastBreak.durationMin,
              overLimit: !!lastBreak.overLimit,
            }
          : null,
        needsAdjustment: decorated.needsAdjustment,
        breakEndMarker,
        nextSlotAt: computeNextSlot(session),
        scheduleIntervalMin: session.scheduleIntervalMin || SLOT_INTERVAL_MIN,
      },
    });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function endMyDay(req: AuthRequest, res: Response): Promise<void> {
  try {
    if (!req.user) return void res.status(401).json({ success: false, message: 'Not authenticated' });

    const emp = await resolveMyEmployee(req.user._id);
    if (!emp) return void res.status(404).json({ success: false, message: 'No employee record linked' });

    const session = await AttendanceSession.endDay(req.user._id);
    const decorated = decorateBreaks(session);

    res.json({
      success: true,
      message: 'Day ended',
      data: {
        startAt: session.startAt,
        endAt: session.endAt,
        workedMin: session.workedMin,
        workedHours: session.workedHours,
        breakUsedMin: session.breakUsedMin,
        realBreakTotalMin: decorated.realTotal,
        needsAdjustment: decorated.needsAdjustment,
        checkInCount: session.checkInCount,
        missedCount: session.missedCount,
        breaks: decorated.breaks,
      },
    });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function getMyToday(req: AuthRequest, res: Response): Promise<void> {
  try {
    if (!req.user) return void res.status(401).json({ success: false, message: 'Not authenticated' });

    // Employee lookup and slot backfill are independent: run together. The
    // backfill already loads today's session, so no second read is needed.
    const [emp, session] = await Promise.all([
      resolveMyEmployee(req.user._id),
      AttendanceSession.backfillMissedSlots(req.user._id),
    ]);
    if (!emp) return void res.status(404).json({ success: false, message: 'No employee record linked' });

    const today = AttendanceSession.todayKey();

    const onBreak = session ? session.breaks.some((b) => !b.end) : false;
    const limit = session ? breakLimitOf(session) : BREAK_LIMIT_MIN;
    const usedNow = session ? liveBreakTotal(session) : 0;
    const decorated = session
      ? decorateBreaks(session)
      : { breaks: [], realTotal: 0, cappedTotal: 0, needsAdjustment: false };

    res.json({
      success: true,
      data: session,
      meta: {
        date: today,
        breakLimitMin: limit,
        baseAllowanceMin: session?.breakLimitMin ?? BREAK_LIMIT_MIN,
        extraAllowanceMin: session?.extraAllowanceMin ?? 0,
        breakUsedLiveMin: usedNow,
        extraBreakMin: Math.max(0, usedNow - limit),
        slotIntervalMin: session?.scheduleIntervalMin ?? SLOT_INTERVAL_MIN,
        graceMin: GRACE_MIN,
        remainingBreakMin: session
          ? Math.max(0, limit - usedNow)
          : limit,
        realBreakTotalMin: decorated.realTotal,
        needsAdjustment: decorated.needsAdjustment,
        breaksDecorated: decorated.breaks,
        canCheckIn: session
          ? session.isWorkingDay && session.isActive && !session.endAt && !onBreak
          : false,
        canBreak: session
          ? session.isWorkingDay &&
            session.isActive &&
            !session.endAt &&
            !onBreak
          : false,
        canEndBreak: onBreak,   // ← always allowed when on break, even over limit
        onBreak,
        isWorkingDay: session ? session.isWorkingDay : true,
        nextSlotAt: session ? computeNextSlot(session) : null,
        missedCount: session ? session.missedCount : 0,
        checkInCount: session ? session.checkInCount : 0,
      },
    });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function getMyDay(req: AuthRequest, res: Response): Promise<void> {
  try {
    if (!req.user) return void res.status(401).json({ success: false, message: 'Not authenticated' });

    const emp = await resolveMyEmployee(req.user._id);
    if (!emp) return void res.status(404).json({ success: false, message: 'No employee record linked' });

    const dateStr = String(req.query.date ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return void res.status(400).json({ success: false, message: 'date must be YYYY-MM-DD' });
    }

    const target = AttendanceSession.normalizeDate(dateStr);
    const session = await AttendanceSession.findOne({
      user: req.user._id,
      date: target,
      isDeleted: false,
    });

    res.json({ success: true, data: session });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function getMyMonthly(req: AuthRequest, res: Response): Promise<void> {
  try {
    if (!req.user) return void res.status(401).json({ success: false, message: 'Not authenticated' });

    const emp = await resolveMyEmployee(req.user._id);
    if (!emp) return void res.status(404).json({ success: false, message: 'No employee record linked' });

    const { year, month } = req.query;
    const y = parseInt(String(year), 10);
    const m = parseInt(String(month), 10);

    if (Number.isNaN(y) || Number.isNaN(m) || m < 0 || m > 11) {
      return void res.status(400).json({ success: false, message: 'Valid year and month (0-11) required' });
    }

    const summary = await AttendanceSession.getMonthlySummary(
      req.user._id,
      new Date(Date.UTC(y, m, 1))
    );

    res.json({ success: true, data: summary });
  } catch (err: any) {
    fail(res, err);
  }
}

/* ══════════════════════════════════════════════════════════════
   ADMIN
   ══════════════════════════════════════════════════════════════ */

export async function listSessions(req: AuthRequest, res: Response): Promise<void> {
  try {
    await requireAdmin(req);

    const {
      date, from, to, employeeId, department, search, active,
      page = '1', limit = '50',
    } = req.query;

    const filter: any = { isDeleted: false };

    if (date) {
      filter.date = AttendanceSession.normalizeDate(String(date));
    } else if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = AttendanceSession.normalizeDate(String(from));
      if (to) filter.date.$lte = AttendanceSession.normalizeDate(String(to));
    }

    if (employeeId) {
      const v = String(employeeId).trim();
      if (/^[a-f\d]{24}$/i.test(v)) filter.employee = v;
      else filter.employeeId = v;
    }

    if (department) filter.department = String(department);
    if (active !== undefined) filter.isActive = active === 'true';

    if (search) {
      filter.$or = [
        { employeeName: { $regex: search, $options: 'i' } },
        { employeeId: { $regex: search, $options: 'i' } },
      ];
    }

    const pageNum = Math.max(1, parseInt(String(page), 10));
    const limitNum = Math.min(500, Math.max(1, parseInt(String(limit), 10)));
    const skip = (pageNum - 1) * limitNum;

    const [rows, total] = await Promise.all([
      AttendanceSession.find(filter).sort({ date: -1, startAt: -1 }).skip(skip).limit(limitNum),
      AttendanceSession.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: rows,
      pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
    });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function getSession(req: AuthRequest, res: Response): Promise<void> {
  try {
    await requireAdmin(req);
    const rec = await AttendanceSession.findById(req.params.id);
    if (!rec || rec.isDeleted) {
      return void res.status(404).json({ success: false, message: 'Session not found' });
    }
    const decorated = decorateBreaks(rec);
    res.json({
      success: true,
      data: {
        ...rec.toObject(),
        breaks: decorated.breaks,
        realBreakTotalMin: decorated.realTotal,
        needsAdjustment: decorated.needsAdjustment,
      },
    });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function getEmployeeMonthly(req: AuthRequest, res: Response): Promise<void> {
  try {
    await requireAdmin(req);

    const { employeeId } = req.params;
    const { year, month } = req.query;
    const y = parseInt(String(year), 10);
    const m = parseInt(String(month), 10);

    if (Number.isNaN(y) || Number.isNaN(m) || m < 0 || m > 11) {
      return void res.status(400).json({ success: false, message: 'Valid year and month (0-11) required' });
    }

    const idStr = String(employeeId);
    const emp = await Employee.findOne(
      /^[a-f\d]{24}$/i.test(idStr)
        ? { _id: idStr, isDeleted: false }
        : { employeeId: idStr, isDeleted: false }
    );
    if (!emp) return void res.status(404).json({ success: false, message: 'Employee not found' });
    if (!emp.user) {
      return void res.status(400).json({ success: false, message: 'Employee has no linked user account' });
    }

    const summary = await AttendanceSession.getMonthlySummary(emp.user, new Date(Date.UTC(y, m, 1)));

    res.json({
      success: true,
      data: {
        employee: {
          _id: emp._id,
          name: emp.name,
          employeeId: emp.employeeId,
          department: emp.department,
          designation: emp.designation,
        },
        ...summary,
      },
    });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function getDayStats(req: AuthRequest, res: Response): Promise<void> {
  try {
    await requireAdmin(req);

    const dateStr = String(req.query.date ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return void res.status(400).json({ success: false, message: 'date must be YYYY-MM-DD' });
    }

    const target = AttendanceSession.normalizeDate(dateStr);

    const [totalEmployees, agg] = await Promise.all([
      Employee.countDocuments({ isDeleted: false }),
      AttendanceSession.aggregate([
        { $match: { date: target, isDeleted: false } },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            active: { $sum: { $cond: ['$isActive', 1, 0] } },
            ended: { $sum: { $cond: ['$endAt', 1, 0] } },
            totalCheckIns: { $sum: '$checkInCount' },
            totalMissed: { $sum: '$missedCount' },
            totalWorkedMin: { $sum: '$workedMin' },
            totalBreakMin: { $sum: '$breakUsedMin' },
          },
        },
      ]),
    ]);

    const s = agg[0] ?? {
      total: 0, active: 0, ended: 0,
      totalCheckIns: 0, totalMissed: 0, totalWorkedMin: 0, totalBreakMin: 0,
    };

    res.json({
      success: true,
      data: {
        date: target,
        totalEmployees,
        sessions: s.total,
        notStarted: Math.max(0, totalEmployees - s.total),
        active: s.active,
        ended: s.ended,
        totalCheckIns: s.totalCheckIns,
        totalMissed: s.totalMissed,
        totalWorkedHours: Math.round((s.totalWorkedMin / 60) * 100) / 100,
        totalBreakMin: s.totalBreakMin,
      },
    });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function forceEndSession(req: AuthRequest, res: Response): Promise<void> {
  try {
    await requireAdmin(req);

    const rec = await AttendanceSession.findById(req.params.id);
    if (!rec || rec.isDeleted) {
      return void res.status(404).json({ success: false, message: 'Session not found' });
    }
    if (rec.endAt) {
      return void res.status(409).json({ success: false, message: 'Session already ended' });
    }

    await AttendanceSession.endDay(rec.user);
    const fresh = await AttendanceSession.findById(rec._id);

    res.json({ success: true, message: 'Session force-ended', data: fresh });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function resetSession(req: AuthRequest, res: Response): Promise<void> {
  try {
    await requireAdmin(req);

    const rec = await AttendanceSession.findById(req.params.id);
    if (!rec || rec.isDeleted) {
      return void res.status(404).json({ success: false, message: 'Session not found' });
    }

    await AttendanceSession.deleteOne({ _id: rec._id });
    res.json({ success: true, message: 'Session deleted. Employee can start a new day.' });
  } catch (err: any) {
    fail(res, err);
  }
}

/* ══════════════════════════════════════════════════════════════
   ADMIN — Adjust a single break's duration
   PATCH /api/attendance-session/:id/breaks/:breakIndex
   body: { durationMin: number, note?: string }
   ══════════════════════════════════════════════════════════════ */

export async function adjustBreakDuration(
  req: AuthRequest,
  res: Response
): Promise<void> {
  try {
    await requireAdmin(req);

    const rec = await AttendanceSession.findById(req.params.id);
    if (!rec || rec.isDeleted) {
      return void res.status(404).json({ success: false, message: 'Session not found' });
    }

    const breakIndex = Number(req.params.breakIndex);
    if (!Number.isInteger(breakIndex)) {
      return void res.status(400).json({ success: false, message: 'Invalid breakIndex' });
    }

    const raw = req.body?.durationMin;
    const durationMin = Number(raw);
    if (!Number.isFinite(durationMin) || durationMin < 0 || durationMin > 24 * 60) {
      return void res.status(400).json({
        success: false,
        message: 'durationMin must be 0–1440',
      });
    }

    const note = typeof req.body?.note === 'string' ? req.body.note.trim() : undefined;

    const updated = await AttendanceSession.adjustBreak(
      rec._id,
      breakIndex,
      durationMin,
      req.user!._id,
      note
    );

    const decorated = decorateBreaks(updated);

    res.json({
      success: true,
      message: 'Break adjusted',
      data: {
        ...updated.toObject(),
        breaks: decorated.breaks,
        realBreakTotalMin: decorated.realTotal,
        needsAdjustment: decorated.needsAdjustment,
      },
    });
  } catch (err: any) {
    fail(res, err);
  }
}

/** Kept: legacy "adjust total" — recomputes capped total only. */
export async function adjustBreak(req: AuthRequest, res: Response): Promise<void> {
  try {
    await requireAdmin(req);

    const rec = await AttendanceSession.findById(req.params.id);
    if (!rec || rec.isDeleted) {
      return void res.status(404).json({ success: false, message: 'Session not found' });
    }

    const value = Number(req.body?.breakUsedMin);
    if (!Number.isFinite(value) || value < 0 || value > 24 * 60) {
      return void res.status(400).json({
        success: false,
        message: 'breakUsedMin must be 0–1440',
      });
    }

    rec.breakUsedMin = value;
    rec.extraBreakMin = Math.max(0, value - breakLimitOf(rec));
    if (rec.endAt && rec.startAt) {
      const totalMin = Math.max(
        0,
        Math.round((rec.endAt.getTime() - rec.startAt.getTime()) / 60_000)
      );
      rec.workedMin = Math.max(0, totalMin - rec.breakUsedMin);
      rec.workedHours = Math.round((rec.workedMin / 60) * 100) / 100;
    }
    await rec.save();

    res.json({ success: true, message: 'Break total adjusted', data: rec });
  } catch (err: any) {
    fail(res, err);
  }
}
/* ══════════════════════════════════════════════════════════════
   ADMIN: add / remove a break by hand
   POST   /attendance-session/breaks   { employeeId, date: 'YYYY-MM-DD', start: 'HH:mm', end: 'HH:mm', note? }
   DELETE /attendance-session/:id/breaks/:breakIndex
   Times are office wall-clock times on that day.
   ══════════════════════════════════════════════════════════════ */

const HHMM_RX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export async function addManualBreak(req: AuthRequest, res: Response): Promise<void> {
  try {
    await requireAdmin(req);
    const { employeeId, date, start, end } = req.body ?? {};
    if (!employeeId) return void res.status(400).json({ success: false, message: 'Choose an employee' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date ?? ''))) {
      return void res.status(400).json({ success: false, message: 'date must be YYYY-MM-DD' });
    }
    if (!HHMM_RX.test(String(start ?? '')) || !HHMM_RX.test(String(end ?? ''))) {
      return void res.status(400).json({ success: false, message: 'Start and end must be HH:mm' });
    }
    const day = new Date(String(date) + 'T00:00:00.000Z');
    const startAt = atTimeOnDate(day, String(start));
    const endAt = atTimeOnDate(day, String(end));
    if (endAt > new Date()) {
      return void res.status(400).json({ success: false, message: 'A break cannot end in the future' });
    }
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : undefined;

    const updated = await AttendanceSession.addManualBreak({
      employeeId: String(employeeId),
      date: day,
      start: startAt,
      end: endAt,
      admin: req.user!._id,
      note,
    });
    res.status(201).json({ success: true, message: 'Break added', data: updated });
  } catch (err: any) {
    fail(res, err);
  }
}

export async function removeBreak(req: AuthRequest, res: Response): Promise<void> {
  try {
    await requireAdmin(req);
    const updated = await AttendanceSession.removeBreak(String(req.params.id), Number(req.params.breakIndex));
    res.json({ success: true, message: 'Break removed', data: updated });
  } catch (err: any) {
    fail(res, err);
  }
}
