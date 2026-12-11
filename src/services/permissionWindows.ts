// services/permissionWindows.ts
// Approved "Permission" (short absence) hours. Time away at the start or end
// of the shift must not make the person late or half-day.
import { Types } from 'mongoose';
import EmployeeRequest from '../model/EmployeeRequest';

export interface PermissionWindow {
  from: string; // "HH:mm" office time
  to: string;
}

const key = (employee: unknown, day: Date) => `${employee}|${day.toISOString().slice(0, 10)}`;

/**
 * Looks up approved permissions between two day keys (inclusive).
 * Only requests approved since this rule exists carry `shiftExcused`, so older
 * attendance records are not changed after the fact.
 */
export async function loadPermissionWindows(
  from: Date,
  to: Date,
  employee?: Types.ObjectId | string
): Promise<(employee: unknown, day: Date) => PermissionWindow[]> {
  const rows = await EmployeeRequest.find({
    type: 'permission',
    status: 'approved',
    isDeleted: false,
    'data.shiftExcused': true,
    'data.permissionDate': { $gte: from, $lt: new Date(to.getTime() + 86_400_000) },
    ...(employee ? { employee } : {}),
  })
    .select('employee data.permissionDate data.fromTime data.toTime')
    .lean();

  const map = new Map<string, PermissionWindow[]>();
  for (const r of rows as any[]) {
    const k = key(r.employee, new Date(r.data.permissionDate));
    map.set(k, [...(map.get(k) ?? []), { from: r.data.fromTime, to: r.data.toTime }]);
  }
  return (emp, day) => map.get(key(emp, day)) ?? [];
}
