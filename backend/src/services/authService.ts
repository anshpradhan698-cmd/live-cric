/**
 * Owner authentication service: first-run setup, password login, mandatory
 * TOTP 2FA, recovery codes, session issue/revoke, password reset and audit.
 * Only one administrator exists; there is no public registration endpoint.
 */
import QRCode from 'qrcode';
import { env, baseUrl } from '../config/env';
import { cache } from './cache';
import {
  hashPassword,
  verifyPassword,
  randomToken,
  sha256,
  constantTimeEqual,
} from '../security/crypto';
import { generateTotpSecret, verifyTotp, otpauthUri, generateRecoveryCodes } from '../security/totp';
import * as adminRepo from '../models/adminRepo';
import { writeAudit } from '../models/auditRepo';
import { ApiError, badRequest, forbidden, unauthorized } from '../middleware/errors';

const MFA_PREFIX = 'mfa:challenge:';
const MFA_TTL_SECONDS = 300;
const MFA_MAX_ATTEMPTS = 5;

export const MAX_LOGIN_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;

export function validatePasswordStrength(password: string): void {
  const problems: string[] = [];
  if (password.length < 12) problems.push('at least 12 characters');
  if (!/[A-Z]/.test(password)) problems.push('an uppercase letter');
  if (!/[a-z]/.test(password)) problems.push('a lowercase letter');
  if (!/[0-9]/.test(password)) problems.push('a number');
  if (!/[^A-Za-z0-9]/.test(password)) problems.push('a symbol');
  if (problems.length > 0) {
    throw badRequest(`Password must contain ${problems.join(', ')}.`, 'weak_password');
  }
}

async function qrFor(uri: string): Promise<string> {
  try {
    return await QRCode.toDataURL(uri, { margin: 1, width: 240 });
  } catch {
    return '';
  }
}

async function createChallenge(adminId: string, scope: 'enroll' | 'totp'): Promise<string> {
  const token = randomToken(32);
  await cache().set(
    `${MFA_PREFIX}${sha256(token)}`,
    JSON.stringify({ adminId, scope, attempts: 0 }),
    MFA_TTL_SECONDS,
  );
  return token;
}

async function readChallenge(token: string): Promise<{ adminId: string; scope: 'enroll' | 'totp'; attempts: number; key: string } | null> {
  const key = `${MFA_PREFIX}${sha256(token)}`;
  const raw = await cache().get(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { adminId: string; scope: 'enroll' | 'totp'; attempts: number };
    return { ...parsed, key };
  } catch {
    return null;
  }
}

export async function getAuthStatus(): Promise<Record<string, unknown>> {
  const admins = await adminRepo.countAdmins();
  return {
    needsSetup: admins === 0,
    sessionIdleMinutes: env.adminSessionIdleMinutes,
    sessionAbsoluteHours: env.adminSessionAbsoluteHours,
    maxLoginAttempts: MAX_LOGIN_ATTEMPTS,
    lockMinutes: LOCK_MINUTES,
  };
}

/* ---------------------------------------------------------------- setup */

export async function setupOwner(params: {
  email: string;
  password: string;
  ip: string;
  userAgent: string;
}): Promise<Record<string, unknown>> {
  if ((await adminRepo.countAdmins()) > 0) {
    throw forbidden('Owner account already exists. First-run setup is closed.');
  }
  validatePasswordStrength(params.password);
  const email = params.email.trim().toLowerCase();
  const passwordHash = await hashPassword(params.password);
  const secret = generateTotpSecret();
  const admin = await adminRepo.createAdmin({ email, passwordHash, totpSecret: secret });
  await writeAudit({
    actor: email,
    action: 'owner_setup_started',
    targetType: 'admin_user',
    targetId: admin.id,
    ip: params.ip,
    userAgent: params.userAgent,
  });
  const uri = otpauthUri(email, secret, 'Private Live Broadcast');
  const challenge = await createChallenge(admin.id, 'enroll');
  return {
    step: 'enroll_2fa',
    challenge,
    totpSecret: secret,
    otpauthUri: uri,
    qrDataUrl: await qrFor(uri),
  };
}

/* ---------------------------------------------------------------- login */

export async function startLogin(params: {
  email: string;
  password: string;
  ip: string;
  userAgent: string;
}): Promise<Record<string, unknown>> {
  const email = params.email.trim().toLowerCase();
  const admin = await adminRepo.getAdminByEmail(email);
  const timestamp = Date.now();

  if (!admin) {
    // Equalise timing so unknown emails are not distinguishable.
    await verifyPassword(params.password, await dummyHash());
    await writeAudit({ actor: email || 'unknown', action: 'login_failed', ip: params.ip, userAgent: params.userAgent, meta: { reason: 'unknown_account' } });
    throw unauthorized('Invalid email or password');
  }

  if (admin.lockedUntil && admin.lockedUntil > timestamp) {
    const minutes = Math.ceil((admin.lockedUntil - timestamp) / 60000);
    throw new ApiError(429, `Too many failed attempts. Account locked for ${minutes} more minute(s).`, 'account_locked');
  }

  const ok = await verifyPassword(params.password, admin.passwordHash);
  if (!ok) {
    const attempts = admin.failedAttempts + 1;
    const lockedUntil = attempts >= MAX_LOGIN_ATTEMPTS ? timestamp + LOCK_MINUTES * 60_000 : null;
    await adminRepo.updateAdmin(admin.id, {
      failedAttempts: lockedUntil ? 0 : attempts,
      lockedUntil,
    });
    await writeAudit({
      actor: admin.email,
      action: lockedUntil ? 'login_locked' : 'login_failed',
      targetType: 'admin_user',
      targetId: admin.id,
      ip: params.ip,
      userAgent: params.userAgent,
      meta: { attempts },
    });
    throw unauthorized(
      lockedUntil
        ? `Invalid credentials. Account locked for ${LOCK_MINUTES} minutes.`
        : 'Invalid email or password',
    );
  }

  if (admin.lockedUntil) {
    await adminRepo.updateAdmin(admin.id, { lockedUntil: null });
  }

  if (!admin.totpEnabled) {
    const secret = generateTotpSecret();
    await adminRepo.updateAdmin(admin.id, { totpSecret: secret });
    const uri = otpauthUri(admin.email, secret, 'Private Live Broadcast');
    const challenge = await createChallenge(admin.id, 'enroll');
    return {
      step: 'enroll_2fa',
      challenge,
      totpSecret: secret,
      otpauthUri: uri,
      qrDataUrl: await qrFor(uri),
    };
  }

  const challenge = await createChallenge(admin.id, 'totp');
  await writeAudit({
    actor: admin.email,
    action: 'login_password_ok',
    targetType: 'admin_user',
    targetId: admin.id,
    ip: params.ip,
    userAgent: params.userAgent,
  });
  return { step: 'totp', challenge };
}

export interface IssuedSession {
  sessionToken: string;
  csrfToken: string;
  expiresAt: number;
}

async function issueSession(adminId: string, ip: string, userAgent: string): Promise<IssuedSession> {
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  const timestamp = Date.now();
  const idleExpiry = timestamp + env.adminSessionIdleMinutes * 60_000;
  const absoluteExpiry = timestamp + env.adminSessionAbsoluteHours * 60 * 60_000;
  const expiresAt = Math.min(idleExpiry, absoluteExpiry);
  await adminRepo.createSession({
    adminId,
    tokenHash: sha256(token),
    csrfToken,
    ip,
    userAgent,
    expiresAt,
  });
  return { sessionToken: token, csrfToken, expiresAt };
}

function hashRecoveryCodes(codes: string[]): string[] {
  return codes.map((code) => sha256(code.toUpperCase()));
}

let timingDummyHash: string | null = null;
async function dummyHash(): Promise<string> {
  if (!timingDummyHash) timingDummyHash = await hashPassword(randomToken(16));
  return timingDummyHash;
}

/**
 * Completes the second factor. During enrollment the owner scans the TOTP
 * secret and confirms one code; afterwards recovery codes are returned once.
 */
export async function verifySecondFactor(params: {
  challengeToken: string;
  code: string;
  ip: string;
  userAgent: string;
}): Promise<{ session: IssuedSession; adminId: string; recoveryCodes?: string[] }> {
  const challenge = await readChallenge(params.challengeToken);
  if (!challenge) throw unauthorized('Verification window expired, please sign in again');

  const admin = await adminRepo.getAdminById(challenge.adminId);
  if (!admin || !admin.totpSecret) throw unauthorized('Owner account unavailable');

  const code = params.code.replace(/[\s-]/g, '');
  let matched = false;
  let usedRecovery: string | null = null;

  if (challenge.scope === 'enroll') {
    matched = verifyTotp(admin.totpSecret, code);
  } else {
    if (verifyTotp(admin.totpSecret, code)) {
      matched = true;
    } else if (admin.recoveryCodes.length > 0) {
      const hashed = sha256(code.toUpperCase());
      const index = admin.recoveryCodes.findIndex((entry) => constantTimeEqual(entry, hashed));
      if (index >= 0) {
        matched = true;
        usedRecovery = hashed;
      }
    }
  }

  if (!matched) {
    const attempts = challenge.attempts + 1;
    if (attempts >= MFA_MAX_ATTEMPTS) {
      await cache().del(challenge.key);
    } else {
      await cache().set(
        challenge.key,
        JSON.stringify({ adminId: challenge.adminId, scope: challenge.scope, attempts }),
        MFA_TTL_SECONDS,
      );
    }
    await writeAudit({
      actor: admin.email,
      action: 'mfa_failed',
      targetType: 'admin_user',
      targetId: admin.id,
      ip: params.ip,
      userAgent: params.userAgent,
      meta: { scope: challenge.scope, attempts },
    });
    throw unauthorized('Invalid verification code');
  }

  await cache().del(challenge.key);
  const timestamp = Date.now();
  let recoveryCodes: string[] | undefined;

  if (challenge.scope === 'enroll') {
    const codes = generateRecoveryCodes(8);
    recoveryCodes = codes;
    await adminRepo.updateAdmin(admin.id, {
      totpEnabled: true,
      recoveryCodes: hashRecoveryCodes(codes),
      failedAttempts: 0,
      lockedUntil: null,
    });
    await writeAudit({
      actor: admin.email,
      action: '2fa_enabled',
      targetType: 'admin_user',
      targetId: admin.id,
      ip: params.ip,
      userAgent: params.userAgent,
    });
  } else if (usedRecovery) {
    const remaining = admin.recoveryCodes.filter((entry) => entry !== usedRecovery);
    await adminRepo.updateAdmin(admin.id, { recoveryCodes: remaining });
    await writeAudit({
      actor: admin.email,
      action: 'recovery_code_used',
      targetType: 'admin_user',
      targetId: admin.id,
      ip: params.ip,
      userAgent: params.userAgent,
      meta: { remaining: remaining.length },
    });
  }

  await adminRepo.updateAdmin(admin.id, {
    lastLoginAt: timestamp,
    lastLoginIp: params.ip,
    failedAttempts: 0,
    lockedUntil: null,
  });

  const session = await issueSession(admin.id, params.ip, params.userAgent);
  await writeAudit({
    actor: admin.email,
    action: 'login_success',
    targetType: 'admin_user',
    targetId: admin.id,
    ip: params.ip,
    userAgent: params.userAgent,
  });
  return { session, adminId: admin.id, recoveryCodes };
}

/* --------------------------------------------------------------- sessions */

export async function logout(session: { id: string; adminEmail: string }, ip: string, userAgent: string): Promise<void> {
  await adminRepo.revokeSession(session.id);
  await writeAudit({ actor: session.adminEmail, action: 'logout', ip, userAgent });
}

export async function revokeSession(admin: adminRepo.AdminUser, sessionId: string, keepSessionId: string, ip: string): Promise<void> {
  if (sessionId === keepSessionId) throw badRequest('Use Sign out to end the current session');
  await adminRepo.revokeSession(sessionId);
  await writeAudit({
    actor: admin.email,
    action: 'session_revoked',
    targetType: 'admin_session',
    targetId: sessionId,
    ip,
  });
}

export async function revokeOtherSessions(admin: adminRepo.AdminUser, keepSessionId: string, ip: string): Promise<number> {
  await adminRepo.revokeAllSessions(admin.id, keepSessionId);
  await writeAudit({ actor: admin.email, action: 'sessions_revoked_all', ip, meta: { kept: keepSessionId } });
  const remaining = await adminRepo.listSessions(admin.id);
  return remaining.filter((session) => !session.revokedAt && session.expiresAt > Date.now()).length;
}

export async function listActiveSessions(adminId: string): Promise<Array<Record<string, unknown>>> {
  const sessions = await adminRepo.listSessions(adminId, 100);
  const timestamp = Date.now();
  return sessions.map((session) => ({
    id: session.id,
    ip: session.ip,
    userAgent: session.userAgent,
    createdAt: session.createdAt,
    lastSeenAt: session.lastSeenAt,
    expiresAt: session.expiresAt,
    active: !session.revokedAt && session.expiresAt > timestamp,
    revokedAt: session.revokedAt,
  }));
}

/* --------------------------------------------------------------- password */

export async function changePassword(params: {
  admin: adminRepo.AdminUser;
  currentPassword: string;
  newPassword: string;
  sessionId: string;
  ip: string;
}): Promise<void> {
  const ok = await verifyPassword(params.currentPassword, params.admin.passwordHash);
  if (!ok) throw unauthorized('Current password is incorrect');
  validatePasswordStrength(params.newPassword);
  if (params.currentPassword === params.newPassword) throw badRequest('New password must be different');
  const hash = await hashPassword(params.newPassword);
  await adminRepo.updateAdmin(params.admin.id, { passwordHash: hash, passwordChangedAt: Date.now() });
  await adminRepo.revokeAllSessions(params.admin.id, params.sessionId);
  await writeAudit({
    actor: params.admin.email,
    action: 'password_changed',
    targetType: 'admin_user',
    targetId: params.admin.id,
    ip: params.ip,
  });
}

export async function requestPasswordReset(params: { email: string; ip: string; userAgent: string }): Promise<{ link: string | null; delivery: 'response' | 'logs' }> {
  const admin = await adminRepo.getAdminByEmail(params.email.trim().toLowerCase());
  let link: string | null = null;
  if (admin) {
    const token = randomToken(32);
    await adminRepo.invalidatePasswordResets(admin.id);
    await adminRepo.createPasswordReset(admin.id, sha256(token), Date.now() + 60 * 60_000);
    link = `${baseUrl()}/admin/?reset=${token}`;
    const expose = process.env.RESET_TOKEN_IN_RESPONSE
      ? ['1', 'true', 'yes'].includes(process.env.RESET_TOKEN_IN_RESPONSE.toLowerCase())
      : !env.isProd;
    if (!expose) {
      // No mail transport is configured in this deployment: the one-time link
      // is written to the server log and the response stays generic.
      console.info(`[owner-password-reset] ${admin.email} ${link} (expires in 60 minutes)`);
      link = null;
    }
    await writeAudit({
      actor: 'anonymous',
      action: 'password_reset_requested',
      targetType: 'admin_user',
      targetId: admin.id,
      ip: params.ip,
      userAgent: params.userAgent,
    });
  }
  return { link, delivery: link ? 'response' : 'logs' };
}

export async function confirmPasswordReset(params: { token: string; newPassword: string; ip: string }): Promise<void> {
  const record = await adminRepo.findPasswordReset(sha256(params.token));
  if (!record || record.usedAt || record.expiresAt <= Date.now()) {
    throw badRequest('Reset link is invalid or has expired', 'invalid_reset');
  }
  validatePasswordStrength(params.newPassword);
  const hash = await hashPassword(params.newPassword);
  await adminRepo.updateAdmin(record.adminId, {
    passwordHash: hash,
    passwordChangedAt: Date.now(),
    failedAttempts: 0,
    lockedUntil: null,
  });
  await adminRepo.markPasswordResetUsed(record.id);
  await adminRepo.invalidatePasswordResets(record.adminId);
  await adminRepo.revokeAllSessions(record.adminId);
  await writeAudit({
    actor: 'owner',
    action: 'password_reset_completed',
    targetType: 'admin_user',
    targetId: record.adminId,
    ip: params.ip,
  });
}

export async function disableSecondFactor(params: {
  admin: adminRepo.AdminUser;
  password: string;
  code: string;
  sessionId: string;
  ip: string;
}): Promise<{ recoveryCodes: string[]; secret: string; otpauthUri: string; qrDataUrl: string }> {
  const ok = await verifyPassword(params.password, params.admin.passwordHash);
  if (!ok) throw unauthorized('Password is incorrect');
  if (!params.admin.totpSecret || !verifyTotp(params.admin.totpSecret, params.code.replace(/[\s-]/g, ''))) {
    throw unauthorized('Invalid verification code');
  }
  // Rotate the secret immediately: 2FA is re-enrolled in the same call so the
  // owner is never left without a second factor.
  const secret = generateTotpSecret();
  const codes = generateRecoveryCodes(8);
  await adminRepo.updateAdmin(params.admin.id, {
    totpSecret: secret,
    totpEnabled: true,
    recoveryCodes: hashRecoveryCodes(codes),
  });
  await adminRepo.revokeAllSessions(params.admin.id, params.sessionId);
  await writeAudit({
    actor: params.admin.email,
    action: '2fa_rotated',
    targetType: 'admin_user',
    targetId: params.admin.id,
    ip: params.ip,
  });
  const uri = otpauthUri(params.admin.email, secret, 'Private Live Broadcast');
  return { recoveryCodes: codes, secret, otpauthUri: uri, qrDataUrl: await qrFor(uri) };
}

export function requireStrongPasswordTester(password: string): boolean {
  try {
    validatePasswordStrength(password);
    return true;
  } catch {
    return false;
  }
}

