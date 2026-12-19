import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { sha256 } from '../security/crypto';
import { getSessionByTokenHash, touchSession, getAdminById, type AdminSession, type AdminUser } from '../models/adminRepo';
import { forbidden, unauthorized, ApiError } from './errors';

export const ADMIN_COOKIE = 'lb_admin_session';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      admin?: AdminUser;
      adminSession?: AdminSession;
      clientIp?: string;
    }
  }
}

export function clientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    const first = forwarded.split(',')[0].trim();
    if (first) return first;
  }
  return req.socket?.remoteAddress || req.ip || 'unknown';
}

export function userAgentOf(req: Request): string {
  const ua = req.headers['user-agent'];
  return typeof ua === 'string' ? ua.slice(0, 300) : 'unknown';
}

export function setAdminCookie(res: Response, token: string, maxAgeMs: number): void {
  res.cookie(ADMIN_COOKIE, token, {
    httpOnly: true,
    secure: env.cookieSecure,
    sameSite: 'strict',
    path: '/',
    maxAge: maxAgeMs,
  });
}

export function clearAdminCookie(res: Response): void {
  res.clearCookie(ADMIN_COOKIE, { path: '/', httpOnly: true, sameSite: 'strict', secure: env.cookieSecure });
}

/** Server-side owner authorization for every /api/admin route. */
export async function requireAdmin(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const token = req.cookies?.[ADMIN_COOKIE];
    if (!token || typeof token !== 'string') throw unauthorized('Owner session required');
    const session = await getSessionByTokenHash(sha256(token));
    if (!session || session.revokedAt) throw unauthorized('Session expired, please sign in again');

    const timestamp = Date.now();
    if (session.expiresAt <= timestamp) throw unauthorized('Session expired, please sign in again');

    // Sliding expiry bounded by the absolute session lifetime.
    const idleExpiry = timestamp + env.adminSessionIdleMinutes * 60_000;
    const absoluteExpiry = session.createdAt + env.adminSessionAbsoluteHours * 60 * 60_000;
    const nextExpiry = Math.min(idleExpiry, absoluteExpiry);
    await touchSession(session.id, timestamp, nextExpiry);

    const admin = await getAdminById(session.adminId);
    if (!admin) throw unauthorized('Owner account unavailable');

    // CSRF: double-submit of the per-session token for state-changing verbs.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const header = req.headers['x-csrf-token'];
      if (typeof header !== 'string' || header !== session.csrfToken) {
        throw new ApiError(403, 'Invalid CSRF token', 'csrf_failed');
      }
    }

    req.admin = admin;
    req.adminSession = { ...session, expiresAt: nextExpiry, lastSeenAt: timestamp };
    next();
  } catch (error) {
    next(error);
  }
}

/** Ensures the owner has completed 2FA enrollment before privileged actions. */
export function require2fa(req: Request, _res: Response, next: NextFunction): void {
  if (!req.admin) {
    next(unauthorized());
    return;
  }
  if (!req.admin.totpEnabled) {
    next(forbidden('Two-factor authentication must be enabled first'));
    return;
  }
  next();
}
