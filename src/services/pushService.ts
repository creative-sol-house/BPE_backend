// services/pushService.ts
// Web push for the CMS PWA: sending, plus the attendance reminders.
//
// Reminders (each sent once per person per day, or once per break):
//   • Arrival:   shortly before the person would be marked late
//                (assigned arrival time + grace − ARRIVAL_REMINDER_LEAD_MIN),
//                if they have not logged in / started the day yet.
//   • Departure: at the assigned leaving time (+ DEPARTURE_REMINDER_OFFSET_MIN),
//                if they arrived and have not ended the day.
//   • Break:     the moment an open break uses up the day's break allowance
//                (base allowance + approved extra).
//
// `runPushReminders()` is safe to call as often as you like (every minute is
// ideal): it only sends what is due and records what it sent in PushLog.
import webpush from 'web-push';
import { Types } from 'mongoose';
import PushSubscription from '../model/PushSubscription';
import PushLog from '../model/PushLog';
import Employee from '../model/employee';
import Attendance from '../model/attendance';
import AttendanceSession, { breakLimitOf, todayKey } from '../model/AttendanceSession';
import { ATTENDANCE_RULES, shiftBounds } from '../utils/attendanceHelper';
import { loadCalendar } from '../utils/workRules';

const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

/** Minutes before the late cut-off that the arrival reminder goes out. */
const ARRIVAL_LEAD_MIN = num(process.env.ARRIVAL_REMINDER_LEAD_MIN, 10);
/** Minutes after the assigned leaving time that the departure reminder goes out. */
const DEPARTURE_OFFSET_MIN = num(process.env.DEPARTURE_REMINDER_OFFSET_MIN, 0);
/** How long after its due time a missed reminder is still worth sending. */
const ARRIVAL_WINDOW_MIN = ARRIVAL_LEAD_MIN + 1;
const DEPARTURE_WINDOW_MIN = 120;
const BREAK_WINDOW_MIN = 60;

const TZ = num(process.env.ATTENDANCE_TZ_OFFSET_MIN, 300);

let configured: boolean | null = null;
export function pushConfigured(): boolean {
  if (configured !== null) return configured;
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) return (configured = false);
  const from = (process.env.EMAIL_FROM || '').match(/[^\s<>"]+@[^\s<>"]+/)?.[0];
  const subject =
    process.env.VAPID_SUBJECT ||
    (from ? `mailto:${from}` : (process.env.CLIENT_URL || '').split(',')[0]) ||
    'mailto:admin@example.com';
  webpush.setVapidDetails(subject, pub, priv);
  return (configured = true);
}

export const vapidPublicKey = () => process.env.VAPID_PUBLIC_KEY || '';

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  requireInteraction?: boolean;
}

/** Send to every device of a user. Dead subscriptions are removed. */
export async function sendToUser(
  userId: Types.ObjectId | string,
  payload: PushPayload,
  opts: { ttlSec?: number } = {}
): Promise<number> {
  if (!pushConfigured()) return 0;
  const subs = await PushSubscription.find({ user: userId }).lean();
  let sent = 0;
  await Promise.all(
    subs.map(async (s: any) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: s.keys },
          JSON.stringify(payload),
          { TTL: opts.ttlSec ?? 60 * 30, urgency: 'high' }
        );
        sent++;
        await PushSubscription.updateOne({ _id: s._id }, { $set: { lastSuccessAt: new Date() } });
      } catch (err: any) {
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          await PushSubscription.deleteOne({ _id: s._id });
        } else {
          console.warn('[push] send failed', err?.statusCode, err?.body || err?.message);
        }
      }
    })
  );
  return sent;
}

/** Claim a reminder key; false if it was already sent. */
async function claim(key: string, user: Types.ObjectId, kind: string): Promise<boolean> {
  try {
    await PushLog.create({ key, user, kind });
    return true;
  } catch (e: any) {
    if (e?.code === 11000) return false;
    throw e;
  }
}

/** "09:10" style office wall-clock time of an instant. */
function clock(at: Date): string {
  const d = new Date(at.getTime() + TZ * 60_000);
  let h = d.getUTCHours();
  const m = String(d.getUTCMinutes()).padStart(2, '0');
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${m} ${ap}`;
}

const dayStr = (d: Date) => d.toISOString().slice(0, 10);

export interface ReminderRunResult {
  checked: number;
  sent: { arrival: number; departure: number; break: number };
  skipped?: string;
}

export async function runPushReminders(now: Date = new Date()): Promise<ReminderRunResult> {
  const result: ReminderRunResult = { checked: 0, sent: { arrival: 0, departure: 0, break: 0 } };
  if (!pushConfigured()) return { ...result, skipped: 'VAPID keys not set' };

  const userIds: Types.ObjectId[] = await PushSubscription.distinct('user');
  if (!userIds.length) return { ...result, skipped: 'no subscribers' };

  const nowMs = now.getTime();
  const today = todayKey(now);
  const off = (await loadCalendar())(today);

  const employees = await Employee.find({ user: { $in: userIds }, isActive: true, isDeleted: false })
    .select('_id user standardCheckIn standardCheckOut')
    .lean();
  if (!employees.length) return { ...result, skipped: 'no active employees subscribed' };
  const empIds = employees.map((e: any) => e._id);

  const [attRows, sessions] = await Promise.all([
    Attendance.find({ employee: { $in: empIds }, date: today, isDeleted: { $ne: true } })
      .select('employee arrivalAt departureAt status halfDayLeave')
      .lean(),
    AttendanceSession.find({ employee: { $in: empIds }, isDeleted: false, date: { $in: [today, new Date(today.getTime() - 86_400_000)] } })
      .select('employee date startAt endAt isActive breaks breakLimitMin extraAllowanceMin')
      .lean(),
  ]);
  const attBy = new Map(attRows.map((a: any) => [String(a.employee), a]));
  const sessBy = new Map<string, any>();
  const openBy = new Map<string, any>();
  for (const s of sessions as any[]) {
    if (s.date.getTime() === today.getTime()) sessBy.set(String(s.employee), s);
    if (s.isActive && (s.breaks || []).some((b: any) => !b.end)) openBy.set(String(s.employee), s);
  }

  for (const emp of employees as any[]) {
    result.checked++;
    const id = String(emp._id);
    const user = emp.user as Types.ObjectId;
    const att: any = attBy.get(id);
    const sess: any = sessBy.get(id);
    const { start, end } = shiftBounds(today, emp);
    const onLeave = att?.status === 'leave';
    const halfLeave = att?.halfDayLeave as 'first' | 'second' | null | undefined;

    const arrived = Boolean(att?.arrivalAt || sess?.startAt);
    const ended = Boolean(att?.departureAt || sess?.endAt);

    // ── Arrival ──
    if (!off && !arrived && !(onLeave && halfLeave !== 'second')) {
      const cutoff = new Date(start.getTime() + ATTENDANCE_RULES.GRACE_MINUTES * 60_000);
      const due = cutoff.getTime() - ARRIVAL_LEAD_MIN * 60_000;
      // (Full leave and first-half leave are skipped above; second-half leave still comes in.)
      if (nowMs >= due && nowMs < due + ARRIVAL_WINDOW_MIN * 60_000 && nowMs < cutoff.getTime()) {
        if (await claim(`arrival:${id}:${dayStr(today)}`, user, 'arrival')) {
          await sendToUser(user, {
            title: 'Mark your arrival',
            body: `Your shift starts at ${clock(start)}. Open CMS before ${clock(cutoff)} so you are not marked late.`,
            url: '/me',
            tag: 'cms-arrival',
            requireInteraction: true,
          });
          result.sent.arrival++;
        }
      }
    }

    // ── Departure ──
    if (!off && arrived && !ended && !(onLeave && halfLeave === 'second')) {
      const due = end.getTime() + DEPARTURE_OFFSET_MIN * 60_000;
      if (nowMs >= due && nowMs < due + DEPARTURE_WINDOW_MIN * 60_000) {
        if (await claim(`departure:${id}:${dayStr(today)}`, user, 'departure')) {
          await sendToUser(user, {
            title: 'Mark your departure',
            body: `Your shift ended at ${clock(end)}. Remember to end your day in CMS before you leave.`,
            url: '/attendance',
            tag: 'cms-departure',
            requireInteraction: true,
          });
          result.sent.departure++;
        }
      }
    }

    // ── Break over the allowance ──
    const open: any = openBy.get(id);
    if (open) {
      const breaks: any[] = open.breaks || [];
      const current = breaks.find((b) => !b.end);
      const usedBefore = breaks.filter((b) => b.end).reduce((s, b) => s + Math.max(0, b.durationMin || 0), 0);
      const allowance = breakLimitOf(open);
      const left = Math.max(0, allowance - usedBefore);
      const startMs = new Date(current.start).getTime();
      const due = startMs + left * 60_000;
      if (nowMs >= due && nowMs < due + BREAK_WINDOW_MIN * 60_000) {
        if (await claim(`break:${id}:${startMs}`, user, 'break')) {
          await sendToUser(user, {
            title: 'Break time is up',
            body:
              left > 0
                ? `You have used your ${allowance} min break allowance for today. End your break now; extra minutes are recorded as extra break.`
                : `Your ${allowance} min break allowance for today is already used, so this break counts as extra break. End it as soon as you can.`,
            url: '/attendance',
            tag: 'cms-break',
            requireInteraction: true,
          });
          result.sent.break++;
        }
      }
    }
  }
  return result;
}
