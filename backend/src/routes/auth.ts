/** Owner-only authentication routes. There is no public admin registration. */
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env';
import {
  clientIp,
  userAgentOf,
  setAdminCookie,
  clearAdminCookie,
  requireAdmin,
} from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import { asyncHandler, badRequest } from '../middleware/errors';
import * as authService from '../services/authService';

const router = Router();
const ipOf = (req: { ip?: string; headers: Record<string, unknown>; socket?: { remoteAddress?: string } }) => clientIp(req as never);

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    throw badRequest('Invalid request data', result.error.issues.map((issue) => issue.path.join('.') + ': ' + issue.message));
  }
  return result.data;
}

const emailSchema = z.string().trim().email().max(200);
const passwordSchema = z.string().min(12).max(200);
const codeSchema = z.string().trim().min(4).max(32);

const authLimiter = rateLimit({
  key: (req) => `auth:${clientIp(req)}`,
  limit: 30,
  windowSeconds: 300,
  message: 'Too many authentication attempts. Please wait a few minutes.',
});

router.get('/status', asyncHandler(async (_req, res) => {
  res.json(await authService.getAuthStatus());
}));

router.post('/setup', authLimiter, asyncHandler(async (req, res) => {
  const body = parseBody(z.object({ email: emailSchema, password: passwordSchema }), req.body);
  const result = await authService.setupOwner({
    email: body.email,
    password: body.password,
    ip: ipOf(req),
    userAgent: userAgentOf(req),
  });
  res.status(201).json(result);
}));

router.post('/setup/verify', authLimiter, asyncHandler(async (req, res) => {
  const body = parseBody(z.object({ challenge: z.string().min(16).max(200), code: codeSchema }), req.body);
  const result = await authService.verifySecondFactor({
    challengeToken: body.challenge,
    code: body.code,
    ip: ipOf(req),
    userAgent: userAgentOf(req),
  });
  setAdminCookie(res, result.session.sessionToken, env.adminSessionAbsoluteHours * 60 * 60_000);
  res.status(201).json({
    adminId: result.adminId,
    csrfToken: result.session.csrfToken,
    expiresAt: result.session.expiresAt,
    recoveryCodes: result.recoveryCodes ?? null,
  });
}));

router.post('/login', authLimiter, asyncHandler(async (req, res) => {
  const body = parseBody(z.object({ email: emailSchema, password: z.string().min(1).max(200) }), req.body);
  const result = await authService.startLogin({
    email: body.email,
    password: body.password,
    ip: ipOf(req),
    userAgent: userAgentOf(req),
  });
  res.json(result);
}));

router.post('/login/verify', authLimiter, asyncHandler(async (req, res) => {
  const body = parseBody(z.object({ challenge: z.string().min(16).max(200), code: codeSchema }), req.body);
  const result = await authService.verifySecondFactor({
    challengeToken: body.challenge,
    code: body.code,
    ip: ipOf(req),
    userAgent: userAgentOf(req),
  });
  setAdminCookie(res, result.session.sessionToken, env.adminSessionAbsoluteHours * 60 * 60_000);
  res.json({
    adminId: result.adminId,
    csrfToken: result.session.csrfToken,
    expiresAt: result.session.expiresAt,
    recoveryCodes: result.recoveryCodes ?? null,
  });
}));

router.post('/logout', requireAdmin, asyncHandler(async (req, res) => {
  await authService.logout(
    { id: req.adminSession!.id, adminEmail: req.admin!.email },
    ipOf(req),
    userAgentOf(req),
  );
  clearAdminCookie(res);
  res.json({ ok: true });
}));

router.get('/session', requireAdmin, asyncHandler(async (req, res) => {
  res.json({
    admin: { id: req.admin!.id, email: req.admin!.email, totpEnabled: req.admin!.totpEnabled },
    session: {
      id: req.adminSession!.id,
      csrfToken: req.adminSession!.csrfToken,
      expiresAt: req.adminSession!.expiresAt,
      lastSeenAt: req.adminSession!.lastSeenAt,
    },
    csrfToken: req.adminSession!.csrfToken,
  });
}));

router.get('/sessions', requireAdmin, asyncHandler(async (req, res) => {
  const sessions = await authService.listActiveSessions(req.admin!.id);
  res.json({ sessions, currentSessionId: req.adminSession!.id });
}));

router.post('/sessions/:id/revoke', requireAdmin, asyncHandler(async (req, res) => {
  await authService.revokeSession(req.admin!, String(req.params.id), req.adminSession!.id, ipOf(req));
  res.json({ ok: true });
}));

router.post('/password', requireAdmin, asyncHandler(async (req, res) => {
  const body = parseBody(
    z.object({ currentPassword: z.string().min(1).max(200), newPassword: passwordSchema }),
    req.body,
  );
  await authService.changePassword({
    admin: req.admin!,
    currentPassword: body.currentPassword,
    newPassword: body.newPassword,
    sessionId: req.adminSession!.id,
    ip: ipOf(req),
  });
  res.json({ ok: true });
}));

router.post('/password/reset/request', authLimiter, asyncHandler(async (req, res) => {
  const body = parseBody(z.object({ email: emailSchema }), req.body);
  const result = await authService.requestPasswordReset({
    email: body.email,
    ip: ipOf(req),
    userAgent: userAgentOf(req),
  });
  // Always generic to avoid account enumeration; link only when explicitly exposed in dev.
  res.json({ ok: true, delivery: result.delivery, link: result.link });
}));

router.post('/password/reset/confirm', authLimiter, asyncHandler(async (req, res) => {
  const body = parseBody(
    z.object({ token: z.string().min(16).max(200), newPassword: passwordSchema }),
    req.body,
  );
  await authService.confirmPasswordReset({ token: body.token, newPassword: body.newPassword, ip: ipOf(req) });
  res.json({ ok: true });
}));

router.post('/2fa/rotate', requireAdmin, asyncHandler(async (req, res) => {
  const body = parseBody(
    z.object({ password: z.string().min(1).max(200), code: codeSchema }),
    req.body,
  );
  const result = await authService.disableSecondFactor({
    admin: req.admin!,
    password: body.password,
    code: body.code,
    sessionId: req.adminSession!.id,
    ip: ipOf(req),
  });
  res.json(result);
}));

export default router;
