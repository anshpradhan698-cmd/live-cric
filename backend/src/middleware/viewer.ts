/**
 * Anonymous public-viewer identity: a random, http-only cookie token whose
 * hash is stored server-side. Viewers never register or log in.
 */
import type { Request, Response } from 'express';
import { env } from '../config/env';
import { randomToken, sha256 } from '../security/crypto';
import { createViewer, getViewerByTokenHash, type Viewer } from '../models/viewerRepo';
import { clientIp, userAgentOf } from './auth';

export const VIEWER_COOKIE = 'lb_viewer';
const VIEWER_COOKIE_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 180;

export async function ensureViewer(req: Request, res: Response): Promise<Viewer> {
  const raw = req.cookies?.[VIEWER_COOKIE];
  if (raw && typeof raw === 'string' && raw.length >= 16) {
    const existing = await getViewerByTokenHash(sha256(raw));
    if (existing) return existing;
  }
  const token = randomToken(24);
  const viewer = await createViewer({
    tokenHash: sha256(token),
    ip: clientIp(req),
    userAgent: userAgentOf(req),
  });
  res.cookie(VIEWER_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.cookieSecure,
    path: '/',
    maxAge: VIEWER_COOKIE_MAX_AGE_MS,
  });
  return viewer;
}

export async function readViewer(req: Request): Promise<Viewer | null> {
  const raw = req.cookies?.[VIEWER_COOKIE];
  if (!raw || typeof raw !== 'string' || raw.length < 16) return null;
  return getViewerByTokenHash(sha256(raw));
}

export function requestOrigin(req: Request): string | undefined {
  const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
  const host = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() || req.headers.host;
  if (!host) return undefined;
  return `${proto || req.protocol || 'https'}://${host}`;
}
