// service/requestHandlers.ts
import { Types } from 'mongoose';
import {
  type IEmployeeRequest,
  type RequestType,
} from '../model/EmployeeRequest';
import Employee from '../model/employee';
import { computeWorkingDays, toMidnightUTC } from './requestHelpers';
import { syncAttendanceDay } from './attendanceDaySync';
import { loadPermissionWindows } from './permissionWindows';
import Attendance from '../model/attendance';
import AttendanceSession, { liveBreakTotal, recomputeBreakTotals } from '../model/AttendanceSession';
import EmployeeBankAccount from '../model/EmployeeBankAccount';
import { evaluateDay, loadCalendar, shiftWindow } from '../utils/workRules';
import { OFFICE_TZ_OFFSET_MIN, officeClock } from '../utils/attendanceHelper';

// ══════════════════════════════════════════════════════════════════════════
// ATTENDANCE UPSERT HELPER
// ══════════════════════════════════════════════════════════════════════════

async function loadEmployeeForAttendance(employeeId: Types.ObjectId) {
  const emp = await Employee.findOne({ _id: employeeId, isDeleted: false }).select(
    'employeeId name department user overtimePerHourAmount'
  );
  return emp;
}

async function upsertAttendanceDay(
  employee: any,
  day: Date,
  patch: Record<string, any>
): Promise<'created' | 'updated' | 'skipped'> {
  const date = toMidnightUTC(day);

  // Include soft-deleted rows: (employee, date) is unique, so a deleted row
  // must be revived rather than duplicated.
  const existing = await Attendance.findOne({ employee: employee._id, date });

  if (existing) {
    if (!existing.isDeleted && (existing.status === 'holiday' || existing.status === 'weekend')) {
      return 'skipped';
    }
    // Work already recorded on the day is kept unless the patch resets it.
    Object.assign(existing, { isDeleted: false, ...patch });
    await existing.save();
    return 'updated';
  }

  await Attendance.create({
    employee: employee._id,
    user: employee.user ?? null,
    employeeId: employee.employeeId,
    employeeName: employee.name,
    department: employee.department ?? '',
    date,
    arrivalAt: null,
    departureAt: null,
    workedHours: 0,
    isDeleted: false,
    source: 'auto',
    ...patch,
  });
  return 'created';
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER: leave  (approved)
// ══════════════════════════════════════════════════════════════════════════
async function applyLeaveEffects(
  req: IEmployeeRequest
): Promise<NonNullable<IEmployeeRequest['appliedEffects']>> {
  const employee = await loadEmployeeForAttendance(req.employee);
  if (!employee) {
    return {
      attendanceRowsCreated: 0,
      attendanceRowsUpdated: 0,
      leaveAllocationRowsTouched: 0,
      appliedAt: new Date(),
      notes: 'Employee not found',
    };
  }

  const { workingDates } = await computeWorkingDays(
    req.data.fromDate!,
    req.data.toDate!
  );

  const halfDay = req.data.halfDay ?? null;
  const isHalfDay = halfDay !== null && workingDates.length === 1;

  // ── Split into paid (covered by balance) and unpaid days ────────────
  // Requests are allowed with no balance left; whatever the balance does
  // not cover is taken as unpaid leave. Type "Unpaid" is always unpaid.
  const fullEmployee = await Employee.findOne({
    _id: req.employee,
    isDeleted: false,
  });
  const type = (req.data.leaveType ?? '').trim().toLowerCase();
  const alwaysUnpaid = type === 'unpaid' || type === 'unpaid leave';
  const dayValue = isHalfDay ? 0.5 : 1;

  const paidByDate = new Map<string, boolean>();
  let paidDays = 0;
  let unpaidDays = 0;
  let touched = 0;

  for (const d of workingDates) {
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    let paid = false;
    if (!alwaysUnpaid && fullEmployee) {
      const slot = fullEmployee.leaveAllocations.find(
        (a) => a.type.trim().toLowerCase() === type && a.year === y && a.month === m
      );
      if (slot) {
        const remaining = (slot.days || 0) + (slot.carriedForward || 0) - (slot.used || 0);
        if (remaining >= dayValue - 1e-9) {
          slot.used = +(slot.used + dayValue).toFixed(2);
          paid = true;
          touched++;
        }
      }
    }
    paidByDate.set(d.toISOString().slice(0, 10), paid);
    if (paid) paidDays += dayValue;
    else unpaidDays += dayValue;
  }

  if (fullEmployee && touched > 0) {
    fullEmployee.markModified('leaveAllocations');
    await fullEmployee.save();
  }

  let created = 0;
  let updated = 0;
  let skipped = 0;

  for (const d of workingDates) {
    const paid = paidByDate.get(d.toISOString().slice(0, 10)) ?? false;
    const notes = `${paid ? '' : 'Unpaid '}Leave: ${req.data.leaveType}${
      isHalfDay ? ` (${halfDay === 'first' ? 'first' : 'second'} half)` : ''
    }`;
    // Half-day leave keeps the worked half (login times stay); a full day
    // of leave clears them.
    const res = await upsertAttendanceDay(
      employee,
      d,
      isHalfDay
        ? { status: 'leave', isPaid: paid, halfDayLeave: halfDay, source: 'auto', notes }
        : {
            status: 'leave',
            isPaid: paid,
            halfDayLeave: null,
            arrivalAt: null,
            departureAt: null,
            departureIsDefault: false,
            workedHours: 0,
            lateByMin: 0,
            earlyArrivalMin: 0,
            overtimeMin: 0,
            extraTimeMin: 0,
            breakMin: 0,
            netWorkMin: 0,
            source: 'auto',
            notes,
          }
    );
    if (isHalfDay) {
      await syncAttendanceDay(employee._id, toMidnightUTC(d)).catch((e) =>
        console.error('half-day leave sync failed (non-fatal):', e)
      );
    }
    if (res === 'created') created++;
    else if (res === 'updated') updated++;
    else skipped++;
  }

  // Record the split on the request so HR and the employee can see it.
  try {
    (req.data as any).paidDays = +paidDays.toFixed(2);
    (req.data as any).unpaidDays = +unpaidDays.toFixed(2);
    (req as any).markModified?.('data');
  } catch {
    /* non-fatal */
  }

  return {
    attendanceRowsCreated: created,
    attendanceRowsUpdated: updated,
    leaveAllocationRowsTouched: touched,
    appliedAt: new Date(),
    notes:
      [
        unpaidDays > 0 ? `${unpaidDays} day(s) unpaid (no balance)` : '',
        skipped > 0 ? `${skipped} row(s) skipped (holiday/weekend)` : '',
      ]
        .filter(Boolean)
        .join('; ') || undefined,
  };
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER: wfh  (approved)
// ══════════════════════════════════════════════════════════════════════════
async function applyWFHEffects(
  req: IEmployeeRequest
): Promise<NonNullable<IEmployeeRequest['appliedEffects']>> {
  const employee = await loadEmployeeForAttendance(req.employee);
  if (!employee) {
    return {
      attendanceRowsCreated: 0,
      attendanceRowsUpdated: 0,
      appliedAt: new Date(),
      notes: 'Employee not found',
    };
  }

  const { workingDates } = await computeWorkingDays(
    req.data.fromDate!,
    req.data.toDate!
  );

  let created = 0;
  let updated = 0;

  for (const d of workingDates) {
    const res = await upsertAttendanceDay(employee, d, {
      status: 'wfh',
      lateByMin: 0,
      source: 'auto',
      notes: `WFH approved${
        req.data.reason ? `: ${req.data.reason.slice(0, 180)}` : ''
      }`,
    });
    if (res === 'created') created++;
    else if (res === 'updated') updated++;
  }

  return {
    attendanceRowsCreated: created,
    attendanceRowsUpdated: updated,
    leaveAllocationRowsTouched: 0,
    appliedAt: new Date(),
  };
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER: permission  (approved)
// ══════════════════════════════════════════════════════════════════════════
// The approved hours are excused: coming in late or leaving early inside them
// does not count as late or half day. The rule itself is applied wherever the
// day is evaluated (see permissionWindows.ts), so a future day works too.
async function applyPermissionEffects(
  req: IEmployeeRequest
): Promise<NonNullable<IEmployeeRequest['appliedEffects']>> {
  req.data.shiftExcused = true;
  (req as any).markModified?.('data');
  return {
    appliedAt: new Date(),
    notes: `${req.data.fromTime} to ${req.data.toTime} excused`,
  };
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER: loan  (approved)
// ══════════════════════════════════════════════════════════════════════════
async function applyLoanEffects(
  req: IEmployeeRequest
): Promise<NonNullable<IEmployeeRequest['appliedEffects']>> {
  const employee = await Employee.findOne({
    _id: req.employee,
    isDeleted: false,
  });
  if (!employee) {
    return {
      appliedAt: new Date(),
      notes: 'Employee not found',
    };
  }

  const amount = Number(req.data.amount ?? 0);
  const installmentsCount = Number(req.data.installments ?? 1);
  const startDate = req.data.repaymentStartDate
    ? new Date(req.data.repaymentStartDate)
    : new Date();

  if (amount <= 0 || installmentsCount <= 0) {
    return {
      appliedAt: new Date(),
      notes: 'Invalid loan amount or installments',
    };
  }

  const { buildInstallmentSchedule } = await import('./loanHelpers');
  const schedule = buildInstallmentSchedule(amount, installmentsCount, startDate);

  const LoanModel = (await import('../model/Loan')).default;

  const existing = await LoanModel.findOne({ request: req._id });
  if (existing) {
    return {
      appliedAt: new Date(),
      notes: 'Loan already exists for this request',
    };
  }

  const loan = await LoanModel.create({
    request: req._id,
    employee: employee._id,
    user: employee.user ?? null,
    employeeId: employee.employeeId,
    employeeName: employee.name,
    department: employee.department ?? '',
    principal: amount,
    currency: req.data.currency ?? 'PKR',
    installmentsCount,
    installmentAmount: schedule[0]?.amount ?? amount,
    outstandingAmount: amount,
    totalPaid: 0,
    startDate: schedule[0]?.dueDate ?? new Date(),
    approvedAt: new Date(),
    approvedBy: req.decidedBy ?? req.user ?? employee._id,
    approvedByName: req.decidedByName ?? '',
    installments: schedule,
    status: 'active',
    reason: req.data.reason,
  });

  return {
    appliedAt: new Date(),
    notes: `Loan created (${loan.installmentsCount} installments)`,
  };
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER: attendance_correction  (approved)
//
// Writes the corrected times to the day's Attendance row AND to the time
// tracker session, because the register shows whichever of the two applies.
// ══════════════════════════════════════════════════════════════════════════
/** A problem the approver can fix: answered with a 400, nothing is applied. */
const fail = (message: string): Error => Object.assign(new Error(message), { status: 400 });

/** "09:05" office time of an instant, for the audit note. */
const officeHHMM = (d: Date | null): string =>
  d ? new Date(d.getTime() + OFFICE_TZ_OFFSET_MIN * 60_000).toISOString().slice(11, 16) : 'none';

async function applyAttendanceCorrectionEffects(
  req: IEmployeeRequest
): Promise<NonNullable<IEmployeeRequest['appliedEffects']>> {
  const employee = await Employee.findOne({ _id: req.employee, isDeleted: false }).select(
    'employeeId name department user standardCheckIn standardCheckOut'
  );
  if (!employee) throw fail('Employee not found');

  const d = req.data;
  const day = toMidnightUTC(d.correctionDate!);
  const inTime = d.approvedCheckIn ?? d.claimedCheckIn;
  const outTime = d.approvedCheckOut ?? d.claimedCheckOut;
  if (!inTime && !outTime) throw fail('Enter the correct check-in or check-out time');

  const [row, session, calendar, permissionsOn] = await Promise.all([
    Attendance.findOne({ employee: employee._id, date: day }),
    AttendanceSession.findOne({ employee: employee._id, date: day, isDeleted: false }),
    loadCalendar(),
    loadPermissionWindows(day, day, employee._id),
  ]);
  const live = row && !row.isDeleted ? row : null;

  const arrivals = [live?.arrivalAt, session?.startAt]
    .filter(Boolean)
    .map((x) => new Date(x as Date).getTime());
  const oldIn = arrivals.length ? new Date(Math.min(...arrivals)) : null;
  const oldOutRaw = session?.endAt ?? live?.departureAt ?? null;
  const oldOut = oldOutRaw ? new Date(oldOutRaw) : null;

  const arrival = inTime ? officeClock(day, inTime, inTime) : oldIn;
  let departure = outTime ? officeClock(day, outTime, outTime) : oldOut;
  if (!arrival) throw fail('There is no check-in on this day yet. Enter the check-in time too.');

  // Shifts that run past midnight end on the next calendar day.
  if (outTime && departure && departure <= arrival) {
    const nextDay = new Date(day.getTime() + 86_400_000);
    if (shiftWindow(day, employee).end > officeClock(nextDay, '00:00', '00:00')) {
      departure = new Date(departure.getTime() + 86_400_000);
    }
  }
  if (departure && departure <= arrival) throw fail('Check-out must be after check-in');
  const now = Date.now();
  if ((inTime && arrival.getTime() > now) || (outTime && departure && departure.getTime() > now)) {
    throw fail('The corrected time is still in the future');
  }

  const halfLeave = live?.status === 'leave' && live.halfDayLeave ? live.halfDayLeave : null;
  const isWfh = live?.status === 'wfh';
  const offDay = calendar(day);

  // ── Tracker session ─────────────────────────────────────────────────
  if (session) {
    session.startAt = arrival;
    if (outTime && departure) {
      for (const b of session.breaks) {
        if (b.end) continue;
        const at = new Date(Math.max(new Date(b.start).getTime(), departure.getTime()));
        b.end = at;
        b.durationMin = Math.max(0, Math.round((at.getTime() - new Date(b.start).getTime()) / 60_000));
      }
      session.markModified('breaks');
      session.endAt = departure;
      session.isActive = false;
      session.autoClosed = false;
    }
    recomputeBreakTotals(session);
  }

  const m = evaluateDay({
    day,
    emp: employee,
    arrival,
    departure,
    breakMin: session ? liveBreakTotal(session) : live?.breakMin ?? 0,
    offDay: !!offDay,
    halfDayLeave: halfLeave,
    permissions: permissionsOn(employee._id, day),
  });

  if (session) {
    session.dayStatus = offDay ? offDay.kind : halfLeave ? 'present' : m.status;
    session.scheduledEndAt = m.scheduledEndAt;
    session.lateByMin = m.lateByMin;
    session.earlyArrivalMin = m.earlyArrivalMin;
    session.overtimeMin = m.overtimeMin;
    session.extraTimeMin = m.extraTimeMin;
    await session.save();
  }

  // ── Attendance row ──────────────────────────────────────────────────
  const patch = {
    arrivalAt: arrival,
    departureAt: departure,
    departureIsDefault: outTime || !departure ? false : !!live?.departureIsDefault,
    workedHours: Math.round((m.netWorkMin / 60) * 100) / 100,
    status: halfLeave ? ('leave' as const) : isWfh ? ('wfh' as const) : offDay ? offDay.kind : m.status,
    lateByMin: m.lateByMin,
    earlyArrivalMin: m.earlyArrivalMin,
    overtimeMin: m.overtimeMin,
    extraTimeMin: m.extraTimeMin,
    breakMin: m.breakMin,
    netWorkMin: m.netWorkMin,
    // A day without a departure may still be running: leave it open for the
    // tracker to finish. A completed correction is locked as a manual mark.
    source: departure ? ('manual' as const) : ('auto' as const),
    markedBy: req.decidedBy ?? null,
    notes: d.correctionNote?.slice(0, 300) || 'Corrected via request',
    isDeleted: false,
  };
  if (row) {
    row.set(patch);
    await row.save();
  } else {
    await Attendance.create({
      employee: employee._id,
      user: employee.user ?? null,
      employeeId: employee.employeeId,
      employeeName: employee.name,
      department: employee.department ?? '',
      date: day,
      ...patch,
    });
  }

  return {
    attendanceRowsCreated: row ? 0 : 1,
    attendanceRowsUpdated: row ? 1 : 0,
    appliedAt: new Date(),
    notes: `Check-in ${officeHHMM(oldIn)} → ${officeHHMM(arrival)}, check-out ${officeHHMM(oldOut)} → ${officeHHMM(departure)}`,
  };
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER: bank_account  (approved)
// The new account becomes the employee's verified primary account. The old one
// stays on file as a secondary account.
// ══════════════════════════════════════════════════════════════════════════
async function applyBankAccountEffects(
  req: IEmployeeRequest
): Promise<NonNullable<IEmployeeRequest['appliedEffects']>> {
  const employee = await Employee.findOne({ _id: req.employee, isDeleted: false }).select('user');
  if (!employee) throw fail('Employee not found');

  const d = req.data;
  const [previous, existing] = await Promise.all([
    EmployeeBankAccount.getPrimary(employee._id),
    EmployeeBankAccount.findOne({
      employee: employee._id,
      bankName: d.bankName,
      accountNumber: d.accountNumber,
      isDeleted: false,
    }),
  ]);

  const account =
    existing ??
    new EmployeeBankAccount({
      employee: employee._id,
      user: employee.user ?? null,
      bankName: d.bankName,
      accountNumber: d.accountNumber,
      createdBy: req.decidedBy ?? null,
    });
  account.set({
    accountTitle: d.accountTitle,
    accountType: d.accountType ?? account.accountType ?? 'savings',
    ...(d.branchName ? { branchName: d.branchName } : {}),
    ...(d.branchCode ? { branchCode: d.branchCode } : {}),
    ...(d.iban ? { iban: d.iban } : {}),
    isPrimary: true, // the model's save hook clears the flag on the others
    status: 'verified',
    verifiedAt: new Date(),
    verifiedBy: req.decidedBy ?? null,
    updatedBy: req.decidedBy ?? null,
  });
  await account.save();

  if (previous && String(previous._id) !== String(account._id)) {
    d.previousBankName = previous.bankName;
    d.previousAccountNumber = previous.accountNumber;
    (req as any).markModified?.('data');
  }
  return { appliedAt: new Date(), notes: `${account.bankName} is now the primary salary account` };
}

// ══════════════════════════════════════════════════════════════════════════
// HANDLER: overtime  (approved)   ← NEW
//
// Overtime is purely a payroll input. We do NOT touch Attendance here.
// On approval we:
//   1. Ensure approvedOvertimeHours / approvedOvertimeRatePerHour /
//      approvedOvertimeAmount are populated (the controller normally does
//      this, but we defensively fill them in so payroll can rely on them).
//   2. Snapshot the employee's current overtimePerHourAmount if the
//      request had no rate at submit time.
// ══════════════════════════════════════════════════════════════════════════
async function applyOvertimeEffects(
  req: IEmployeeRequest
): Promise<NonNullable<IEmployeeRequest['appliedEffects']>> {
  const employee = await Employee.findOne({
    _id: req.employee,
    isDeleted: false,
  }).select('overtimePerHourAmount');

  if (!employee) {
    return {
      appliedAt: new Date(),
      notes: 'Employee not found',
    };
  }

  // ── Fill in any missing approved values ──────────────────────────────
  let hours = Number(
    req.data.approvedOvertimeHours ?? req.data.overtimeHours ?? 0
  );
  if (!(hours > 0)) {
    const [fh, fm] = (req.data.overtimeFromTime ?? '00:00').split(':').map(Number);
    const [th, tm] = (req.data.overtimeToTime ?? '00:00').split(':').map(Number);
    hours = (th * 60 + tm - (fh * 60 + fm)) / 60;
  }
  hours = +Math.max(0, Math.min(24, hours)).toFixed(2);

  let rate = Number(
    req.data.approvedOvertimeRatePerHour ??
      req.data.overtimeRatePerHour ??
      employee.overtimePerHourAmount ??
      0
  );
  rate = +Math.max(0, rate).toFixed(2);

  req.data.approvedOvertimeHours = hours;
  req.data.approvedOvertimeRatePerHour = rate;
  req.data.approvedOvertimeAmount = +(hours * rate).toFixed(2);

  // markModified so the save triggered by the controller persists these
  (req as any).markModified?.('data');

  return {
    appliedAt: new Date(),
    notes: `Overtime approved: ${hours}h @ ${rate}/h = ${req.data.approvedOvertimeAmount}`,
  };
}

// ══════════════════════════════════════════════════════════════════════════
// REGISTRY
// ══════════════════════════════════════════════════════════════════════════
export const REQUEST_HANDLERS: Partial<
  Record<
    RequestType,
    (req: IEmployeeRequest) => Promise<NonNullable<IEmployeeRequest['appliedEffects']>>
  >
> = {
  leave: applyLeaveEffects,
  wfh: applyWFHEffects,
  permission: applyPermissionEffects,
  attendance_correction: applyAttendanceCorrectionEffects,
  loan: applyLoanEffects,
  overtime: applyOvertimeEffects,   // ← NEW
  bank_account: applyBankAccountEffects,
};

export async function runHandlerForApproval(
  req: IEmployeeRequest
): Promise<NonNullable<IEmployeeRequest['appliedEffects']> | null> {
  const handler = REQUEST_HANDLERS[req.type];
  if (!handler) return null;
  return handler(req);
}

/**
 * Effects that need the request to be saved as approved first, because the
 * attendance rules read approved requests from the database.
 */
export async function runAfterApproval(req: IEmployeeRequest): Promise<void> {
  if (req.type === 'break' && req.data.breakDate) {
    // Raise that day's allowance (a future day picks it up when it starts).
    await AttendanceSession.syncApprovedBreakMinutes(req.employee, req.data.breakDate);
  }
  if (req.type === 'permission' && req.data.permissionDate) {
    await syncAttendanceDay(req.employee, toMidnightUTC(req.data.permissionDate));
  }
}
