// services/notificationService.ts
// Tells the admins about employee requests: a row for the in-app bell plus a
// web push to every device they allowed notifications on.
import { Types } from 'mongoose';
import Notification from '../model/Notification';
import User from '../model/user';
import { sendToUser } from './pushService';

/** Never hold up the employee's submit for a slow push service. */
const PUSH_WAIT_MS = 4000;

/** Main admins and everyone who has the Requests module. */
async function requestApprovers(exclude?: Types.ObjectId | string | null): Promise<Types.ObjectId[]> {
  const users = await User.find({
    isDeleted: false,
    isActive: true,
    $or: [{ isMainAdmin: true }, { status: 'active', 'permissions.module': 'requests' }],
  })
    .select('_id')
    .lean();
  return users.map((u: any) => u._id).filter((id: Types.ObjectId) => String(id) !== String(exclude ?? ''));
}

const day = (v: unknown): string => {
  const d = v ? new Date(v as any) : null;
  return d && !Number.isNaN(d.getTime())
    ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    : '';
};

/** One line about the request. Account numbers are left out on purpose. */
function describe(type: string, d: any): string {
  switch (type) {
    case 'leave':
    case 'wfh': {
      const from = day(d.fromDate);
      const to = day(d.toDate);
      const label = type === 'leave' ? `${String(d.leaveType ?? '').replace(/\s*leave$/i, '')} leave`.trim() : 'Work from home';
      return `${label}, ${from === to ? from : `${from} to ${to}`}`;
    }
    case 'attendance_correction':
      return `Attendance correction for ${day(d.correctionDate)}`;
    case 'permission':
      return `Permission on ${day(d.permissionDate)}, ${d.fromTime} to ${d.toTime}`;
    case 'overtime':
      return `Overtime on ${day(d.overtimeDate)}, ${d.overtimeHours ?? 0} h`;
    case 'break':
      return `Extra break on ${day(d.breakDate)}, ${d.breakMinutes ?? 0} min`;
    case 'bank_account':
      return `Change bank account to ${d.bankName ?? 'a new bank'}`;
    case 'salary_certificate':
      return 'Salary certificate';
    case 'loan':
      return `Loan of ${d.currency ?? 'PKR'} ${Number(d.amount ?? 0).toLocaleString('en-US')}`;
    default:
      return String(type).replace(/_/g, ' ');
  }
}

/** Best effort: a failed notification never fails the request itself. */
export async function notifyNewRequest(
  doc: { _id: any; type: string; data: any },
  employeeName: string,
  submittedBy?: Types.ObjectId | string | null
): Promise<void> {
  try {
    const admins = await requestApprovers(submittedBy);
    if (!admins.length) return;
    const title = `New request from ${employeeName}`;
    const body = describe(doc.type, doc.data ?? {});
    const url = `/requests?tab=all&open=${doc._id}`;

    await Notification.insertMany(
      admins.map((user) => ({ user, kind: 'request', title, body, url, request: doc._id }))
    );

    // Serverless stops when the response is sent, so wait for the push here.
    await Promise.race([
      Promise.allSettled(
        admins.map((id) =>
          sendToUser(id, { title, body, url, tag: `cms-request-${doc._id}` }, { ttlSec: 24 * 3600 })
        )
      ),
      new Promise((r) => setTimeout(r, PUSH_WAIT_MS)),
    ]);
  } catch (e) {
    console.error('notifyNewRequest failed (non-fatal):', e);
  }
}

/** Once a request is decided or cancelled, nobody needs its alert any more. */
export async function clearRequestNotifications(requestId: Types.ObjectId | string): Promise<void> {
  try {
    await Notification.updateMany({ request: requestId, readAt: null }, { $set: { readAt: new Date() } });
  } catch (e) {
    console.error('clearRequestNotifications failed (non-fatal):', e);
  }
}
