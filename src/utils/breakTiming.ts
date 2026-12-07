// utils/breakTiming.ts
// Validation + sync for the admin-assigned daily break allowance (minutes).
// It lives on Employee (source of truth for attendance sessions) and is
// mirrored on User. The employee may use it at any time, in slices.
import { Types } from 'mongoose';

export const DEFAULT_BREAK_ALLOWANCE_MIN = 60;
export const MAX_BREAK_ALLOWANCE_MIN = 480;

export type BreakAllowanceResult =
  | { ok: true; changed: false }
  | { ok: true; changed: true; minutes: number }
  | { ok: false; error: string };

/** Validate `breakAllowanceMin` from a request body (undefined = no change). */
export function parseBreakAllowance(input: any): BreakAllowanceResult {
  if (input === undefined) return { ok: true, changed: false };
  if (input === null || input === '') {
    return { ok: true, changed: true, minutes: DEFAULT_BREAK_ALLOWANCE_MIN };
  }
  const n = Number(input);
  if (!Number.isFinite(n) || n < 0 || n > MAX_BREAK_ALLOWANCE_MIN) {
    return {
      ok: false,
      error: `breakAllowanceMin must be a number of minutes between 0 and ${MAX_BREAK_ALLOWANCE_MIN}`,
    };
  }
  return { ok: true, changed: true, minutes: Math.round(n) };
}

/** Copy the allowance onto the linked User document (best effort). */
export async function syncUserBreakAllowance(
  userId: Types.ObjectId | string | null | undefined,
  minutes: number
): Promise<void> {
  if (!userId) return;
  // Lazy import avoids a model import cycle (user ↔ employee hooks).
  const { default: User } = await import('../model/user');
  await User.updateOne({ _id: userId }, { $set: { breakAllowanceMin: minutes } });
}
