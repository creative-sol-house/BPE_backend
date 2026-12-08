// services/attendanceAutoService.ts
import Attendance from '../model/attendance';
import Employee from '../model/employee';
import { officeDayKey } from '../utils/attendanceHelper';
import { syncAttendanceDay, closeForgottenDays } from './attendanceDaySync';
import type { IUser } from '../model/user';

/**
 * Called right after a successful login. Records the first arrival of the
 * office-local day, then lets the day sync work out late / early arrival.
 *
 *  - No linked Employee → skip.
 *  - A MANUAL row for today → never touched.
 *  - Already arrived today → keep the first arrival.
 *  - Off days (weekly off, alternate Saturday, holiday) still record the
 *    arrival: any work then is counted as extra time.
 */
export async function markArrival(user: IUser): Promise<void> {
  try {
    const today = officeDayKey();

    // Independent lookups: fetch together to save a database round trip.
    const [emp, existing] = await Promise.all([
      Employee.findOne({ user: user._id, isDeleted: false })
        .select('_id user employeeId name department')
        .lean(),
      Attendance.findOne({ user: user._id, date: today, isDeleted: false })
        .select('source arrivalAt status halfDayLeave')
        .lean(),
    ]);
    if (!emp) return;

    // Close earlier days the person forgot to end (default leaving time).
    await closeForgottenDays(emp._id).catch((e) => console.error('closeForgottenDays failed (non-fatal):', e));

    // Admin marks and approved leave days are never touched by logins.
    // A half-day leave still records the worked half.
    if (existing && (existing.source === 'manual' || (existing.status === 'leave' && !existing.halfDayLeave))) return;

    if (!existing) {
      try {
        await Attendance.create({
          employee: emp._id,
          user: emp.user || null,
          employeeId: emp.employeeId,
          employeeName: emp.name,
          department: emp.department || '',
          date: today,
          arrivalAt: new Date(),
          status: 'present',
          source: 'auto',
        });
      } catch (e: any) {
        if (e?.code !== 11000) throw e; // race with another login: fine
      }
    } else if (!existing.arrivalAt) {
      await Attendance.updateOne({ _id: existing._id }, { $set: { arrivalAt: new Date() } });
    }

    await syncAttendanceDay(emp._id, today, { clearDeparture: true });
  } catch (err) {
    console.error('markArrival failed (non-fatal):', err);
  }
}

/**
 * Called right before logout. Logging out counts as leaving for now (the
 * latest logout wins); leaving around half time makes it a half day. If the
 * person ended the day in the time tracker, that end time is used instead.
 */
export async function markDeparture(user: IUser): Promise<void> {
  try {
    const emp = await Employee.findOne({ user: user._id, isDeleted: false })
      .select('_id')
      .lean();
    if (!emp) return;
    await syncAttendanceDay(emp._id, officeDayKey(), { departureAt: new Date() });
  } catch (err) {
    console.error('markDeparture failed (non-fatal):', err);
  }
}
