// utils/authUserCache.ts
//
// Short-lived cache of the signed-in user, used by the `authenticate`
// middleware. Without it every API request spends one extra database
// round trip loading the same user again.
//
// The cache holds the raw BSON bytes of the user; each request decodes its
// own copy and hydrates its own document, so no two requests ever share a
// mutable object. Any write to the User collection in this process clears
// the cache (see the hooks in model/user.ts). Other server instances may
// serve a stale copy for at most TTL_MS.
import mongoose from 'mongoose';

const { BSON } = mongoose.mongo;

const TTL_MS = 10_000;
const MAX_ENTRIES = 1_000;

const cache = new Map<string, { bytes: Uint8Array; expires: number }>();

export function getCachedAuthUser(userId: string): Record<string, any> | null {
  const hit = cache.get(userId);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    cache.delete(userId);
    return null;
  }
  return BSON.deserialize(hit.bytes);
}

export function setCachedAuthUser(userId: string, raw: Record<string, any>): void {
  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(userId, { bytes: BSON.serialize(raw), expires: Date.now() + TTL_MS });
}

export function clearAuthUserCache(): void {
  cache.clear();
}
