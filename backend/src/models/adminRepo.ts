import { db, newId, now, asNumber, parseJson } from '../database/client';

export interface AdminUser {
  id: string;
  email: string;
  passwordHash: string;
  totpSecret: string | null;
  totpEnabled: boolean;
  recoveryCodes: string[];
  failedAttempts: number;
  lockedUntil: number | null;
  lastLoginAt: number | null;
  lastLoginIp: string | null;
  passwordChangedAt: number | null;
  createdAt: number;
}

export interface AdminSession {
  id: string;
  adminId: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  revokedAt: number | null;
  csrfToken: string;
}

function mapAdmin(row: Record<string, any>): AdminUser {
  return {
    id: String(row.id),
    email: String(row.email),
    passwordHash: String(row.password_hash),
    totpSecret: row.totp_secret ? String(row.totp_secret) : null,
    totpEnabled: asNumber(row.totp_enabled) === 1,
    recoveryCodes: parseJson<string[]>(row.recovery_codes, []),
    failedAttempts: asNumber(row.failed_attempts),
    lockedUntil: row.locked_until == null ? null : asNumber(row.locked_until),
    lastLoginAt: row.last_login_at == null ? null : asNumber(row.last_login_at),
    lastLoginIp: row.last_login_ip ? String(row.last_login_ip) : null,
    passwordChangedAt: row.password_changed_at == null ? null : asNumber(row.password_changed_at),
    createdAt: asNumber(row.created_at),
  };
}

function mapSession(row: Record<string, any>): AdminSession {
  return {
    id: String(row.id),
    adminId: String(row.admin_id),
    ip: row.ip ? String(row.ip) : null,
    userAgent: row.user_agent ? String(row.user_agent) : null,
    createdAt: asNumber(row.created_at),
    lastSeenAt: asNumber(row.last_seen_at),
    expiresAt: asNumber(row.expires_at),
    revokedAt: row.revoked_at == null ? null : asNumber(row.revoked_at),
    csrfToken: String(row.csrf_token),
  };
}

export async function countAdmins(): Promise<number> {
  const result = await db.query<{ total: number }>('SELECT COUNT(*) AS total FROM admin_users');
  return asNumber(result.rows[0]?.total);
}

export async function getAdminByEmail(email: string): Promise<AdminUser | null> {
  const result = await db.query('SELECT * FROM admin_users WHERE LOWER(email) = LOWER(?) LIMIT 1', [email]);
  return result.rows[0] ? mapAdmin(result.rows[0]) : null;
}

export async function getAdminById(id: string): Promise<AdminUser | null> {
  const result = await db.query('SELECT * FROM admin_users WHERE id = ? LIMIT 1', [id]);
  return result.rows[0] ? mapAdmin(result.rows[0]) : null;
}

export async function createAdmin(params: {
  email: string;
  passwordHash: string;
  totpSecret: string | null;
}): Promise<AdminUser> {
  const id = newId();
  await db.query(
    `INSERT INTO admin_users (id, email, password_hash, totp_secret, totp_enabled, recovery_codes, created_at)
     VALUES (?, ?, ?, ?, 0, '[]', ?)`,
    [id, params.email.toLowerCase(), params.passwordHash, params.totpSecret, now()],
  );
  const admin = await getAdminById(id);
  if (!admin) throw new Error('Admin creation failed');
  return admin;
}

export async function updateAdmin(
  id: string,
  patch: Partial<{
    email: string;
    passwordHash: string;
    totpSecret: string | null;
    totpEnabled: boolean;
    recoveryCodes: string[];
    failedAttempts: number;
    lockedUntil: number | null;
    lastLoginAt: number;
    lastLoginIp: string | null;
    passwordChangedAt: number;
  }>,
): Promise<void> {
  const fields: string[] = [];
  const values: Array<string | number | null> = [];
  const set = (column: string, value: string | number | null): void => {
    fields.push(`${column} = ?`);
    values.push(value);
  };
  if (patch.email !== undefined) set('email', patch.email.toLowerCase());
  if (patch.passwordHash !== undefined) set('password_hash', patch.passwordHash);
  if (patch.totpSecret !== undefined) set('totp_secret', patch.totpSecret);
  if (patch.totpEnabled !== undefined) set('totp_enabled', patch.totpEnabled ? 1 : 0);
  if (patch.recoveryCodes !== undefined) set('recovery_codes', JSON.stringify(patch.recoveryCodes));
  if (patch.failedAttempts !== undefined) set('failed_attempts', patch.failedAttempts);
  if (patch.lockedUntil !== undefined) set('locked_until', patch.lockedUntil);
  if (patch.lastLoginAt !== undefined) set('last_login_at', patch.lastLoginAt);
  if (patch.lastLoginIp !== undefined) set('last_login_ip', patch.lastLoginIp);
  if (patch.passwordChangedAt !== undefined) set('password_changed_at', patch.passwordChangedAt);
  if (fields.length === 0) return;
  values.push(id);
  await db.query(`UPDATE admin_users SET ${fields.join(', ')} WHERE id = ?`, values);
}

/* Sessions ------------------------------------------------------------------ */

export async function createSession(params: {
  adminId: string;
  tokenHash: string;
  csrfToken: string;
  ip: string | null;
  userAgent: string | null;
  expiresAt: number;
}): Promise<AdminSession> {
  const id = newId();
  const timestamp = now();
  await db.query(
    `INSERT INTO admin_sessions (id, token_hash, admin_id, ip, user_agent, created_at, last_seen_at, expires_at, csrf_token)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, params.tokenHash, params.adminId, params.ip, params.userAgent, timestamp, timestamp, params.expiresAt, params.csrfToken],
  );
  return {
    id,
    adminId: params.adminId,
    ip: params.ip,
    userAgent: params.userAgent,
    createdAt: timestamp,
    lastSeenAt: timestamp,
    expiresAt: params.expiresAt,
    revokedAt: null,
    csrfToken: params.csrfToken,
  };
}

export async function getSessionByTokenHash(tokenHash: string): Promise<AdminSession | null> {
  const result = await db.query('SELECT * FROM admin_sessions WHERE token_hash = ? LIMIT 1', [tokenHash]);
  return result.rows[0] ? mapSession(result.rows[0]) : null;
}

export async function touchSession(id: string, lastSeenAt: number, expiresAt: number): Promise<void> {
  await db.query('UPDATE admin_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?', [
    lastSeenAt,
    expiresAt,
    id,
  ]);
}

export async function revokeSession(id: string): Promise<void> {
  await db.query('UPDATE admin_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [now(), id]);
}

export async function revokeAllSessions(adminId: string, exceptSessionId?: string): Promise<void> {
  if (exceptSessionId) {
    await db.query('UPDATE admin_sessions SET revoked_at = ? WHERE admin_id = ? AND id <> ? AND revoked_at IS NULL', [
      now(),
      adminId,
      exceptSessionId,
    ]);
  } else {
    await db.query('UPDATE admin_sessions SET revoked_at = ? WHERE admin_id = ? AND revoked_at IS NULL', [
      now(),
      adminId,
    ]);
  }
}

export async function listSessions(adminId: string, limit = 50): Promise<AdminSession[]> {
  const result = await db.query(
    'SELECT * FROM admin_sessions WHERE admin_id = ? ORDER BY last_seen_at DESC LIMIT ?',
    [adminId, limit],
  );
  return result.rows.map(mapSession);
}

export async function pruneExpiredSessions(): Promise<void> {
  await db.query('DELETE FROM admin_sessions WHERE expires_at < ? OR revoked_at IS NOT NULL', [
    now() - 7 * 24 * 60 * 60 * 1000,
  ]);
}

/* Password reset ------------------------------------------------------------- */

export async function createPasswordReset(adminId: string, tokenHash: string, expiresAt: number): Promise<void> {
  await db.query(
    'INSERT INTO password_reset_tokens (id, admin_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
    [newId(), adminId, tokenHash, expiresAt, now()],
  );
}

export async function findPasswordReset(tokenHash: string): Promise<{ id: string; adminId: string; expiresAt: number; usedAt: number | null } | null> {
  const result = await db.query('SELECT * FROM password_reset_tokens WHERE token_hash = ? LIMIT 1', [tokenHash]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    adminId: String(row.admin_id),
    expiresAt: asNumber(row.expires_at),
    usedAt: row.used_at == null ? null : asNumber(row.used_at),
  };
}

export async function markPasswordResetUsed(id: string): Promise<void> {
  await db.query('UPDATE password_reset_tokens SET used_at = ? WHERE id = ?', [now(), id]);
}

export async function invalidatePasswordResets(adminId: string): Promise<void> {
  await db.query('UPDATE password_reset_tokens SET used_at = ? WHERE admin_id = ? AND used_at IS NULL', [
    now(),
    adminId,
  ]);
}
