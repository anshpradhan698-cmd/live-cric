import { db, newId, now, asNumber, parseJson } from '../database/client';

export interface AuditEntry {
  id: string;
  actor: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  ip: string | null;
  userAgent: string | null;
  meta: Record<string, unknown>;
  createdAt: number;
}

export async function writeAudit(entry: {
  actor: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  meta?: Record<string, unknown>;
}): Promise<void> {
  await db.query(
    `INSERT INTO audit_logs (id, actor, action, target_type, target_id, ip, user_agent, meta, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId(),
      entry.actor,
      entry.action,
      entry.targetType ?? null,
      entry.targetId ?? null,
      entry.ip ?? null,
      entry.userAgent ?? null,
      JSON.stringify(entry.meta ?? {}),
      now(),
    ],
  );
}

export async function listAudit(params: { limit?: number; offset?: number } = {}): Promise<{
  entries: AuditEntry[];
  total: number;
}> {
  const limit = Math.min(params.limit ?? 60, 200);
  const offset = params.offset ?? 0;
  const rows = await db.query('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ? OFFSET ?', [limit, offset]);
  const totalRow = await db.query<{ total: number }>('SELECT COUNT(*) AS total FROM audit_logs');
  return {
    entries: rows.rows.map((row: Record<string, any>) => ({
      id: String(row.id),
      actor: String(row.actor),
      action: String(row.action),
      targetType: row.target_type ? String(row.target_type) : null,
      targetId: row.target_id ? String(row.target_id) : null,
      ip: row.ip ? String(row.ip) : null,
      userAgent: row.user_agent ? String(row.user_agent) : null,
      meta: parseJson<Record<string, unknown>>(row.meta, {}),
      createdAt: asNumber(row.created_at),
    })),
    total: asNumber(totalRow.rows[0]?.total),
  };
}
