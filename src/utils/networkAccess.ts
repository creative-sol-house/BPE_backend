// utils/networkAccess.ts
import { Request } from 'express';

const RESTRICTED_EMP_IPS: Record<string, string[]> = {
  'EMP-00003': ['119.73.101.47'], // Aqdas Eman
  'EMP-00004': ['119.73.101.47'], // Aiza Amir
  'EMP-00005': ['119.73.101.71'], // Hajra Shahbaz
  'EMP-00006': ['119.73.101.47'], // Syed Zurain Haider Shah
};

const RESTRICTED_USER_IPS: Record<string, string[]> = {
  '6af4666c6b9d5e87922f2d8f': ['119.73.101.71'],
};

export function normalizeIp(rawIp?: string | null): string {
  if (!rawIp) return '';
  let ip = rawIp.trim();

  // If a comma-separated list slips through, take the first (client) IP
  if (ip.includes(',')) {
    ip = ip.split(',')[0].trim();
  }

  // Strip IPv6-mapped IPv4 prefix
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }

  // Normalize IPv6 loopback
  if (ip === '::1') {
    ip = '127.0.0.1';
  }

  return ip;
}

export function getClientIp(req: Request): string {
  // Prefer platform/proxy headers when deployed behind Vercel/reverse proxies
  const vercelForwarded = req.headers['x-vercel-forwarded-for'];
  if (typeof vercelForwarded === 'string' && vercelForwarded.length > 0) {
    return normalizeIp(vercelForwarded);
  }

  const xRealIp = req.headers['x-real-ip'];
  if (typeof xRealIp === 'string' && xRealIp.length > 0) {
    return normalizeIp(xRealIp);
  }

  const xForwardedFor = req.headers['x-forwarded-for'];
  if (typeof xForwardedFor === 'string' && xForwardedFor.length > 0) {
    return normalizeIp(xForwardedFor);
  }

  return normalizeIp(req.ip || req.socket?.remoteAddress);
}

function isIpInAllowlist(allowedIps: string[] | undefined, clientIp: string): boolean {
  if (!allowedIps || allowedIps.length === 0) {
    return true;
  }

  const normalizedClientIp = normalizeIp(clientIp);
  return allowedIps
    .map(normalizeIp)
    .filter((ip) => ip.length > 0 && ip !== 'YOUR_TARGET_IP_HERE')
    .includes(normalizedClientIp);
}

/**
 * Office-network login restriction. OFF for now (7 Dec 2026) so everyone
 * can log in from anywhere. Turn it back on by setting
 * NETWORK_RESTRICTION_ENABLED=true in the backend environment.
 */
export function isNetworkRestrictionEnabled(): boolean {
  return String(process.env.NETWORK_RESTRICTION_ENABLED ?? '').trim().toLowerCase() === 'true';
}

export function isAllowedForEmployee(
  empId: unknown,
  clientIp: string,
  userId?: unknown
): boolean {
  if (!isNetworkRestrictionEnabled()) return true;

  const normalizedUserId = userId ? String(userId).trim().toLowerCase() : '';
  const hasUserRestriction =
    Boolean(normalizedUserId) &&
    Object.prototype.hasOwnProperty.call(RESTRICTED_USER_IPS, normalizedUserId);

  if (hasUserRestriction && !isIpInAllowlist(RESTRICTED_USER_IPS[normalizedUserId], clientIp)) {
    return false;
  }

  if (!empId) return true;
  const normalizedEmpId = String(empId).trim().toUpperCase();
  const allowedIps = RESTRICTED_EMP_IPS[normalizedEmpId];

  // No IP restriction configured for this employee
  if (!allowedIps || allowedIps.length === 0) {
    return true;
  }

  return isIpInAllowlist(allowedIps, clientIp);
}
