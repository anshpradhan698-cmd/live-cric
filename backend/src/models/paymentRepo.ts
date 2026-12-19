import { db, newId, now, asNumber, parseJson } from '../database/client';

export type PaymentStatus = 'created' | 'pending' | 'paid' | 'failed' | 'refunded';

export interface PaymentTransaction {
  id: string;
  eventId: string;
  viewerId: string | null;
  gateway: string;
  gatewayOrderId: string | null;
  gatewayPaymentId: string | null;
  amount: number;
  currency: string;
  status: PaymentStatus;
  method: string | null;
  receipt: string | null;
  testMode: boolean;
  signatureVerified: boolean;
  failureReason: string | null;
  refundedAmount: number;
  createdAt: number;
  updatedAt: number;
  paidAt: number | null;
}

function mapTransaction(row: Record<string, any>): PaymentTransaction {
  return {
    id: String(row.id),
    eventId: String(row.event_id),
    viewerId: row.viewer_id ? String(row.viewer_id) : null,
    gateway: String(row.gateway),
    gatewayOrderId: row.gateway_order_id ? String(row.gateway_order_id) : null,
    gatewayPaymentId: row.gateway_payment_id ? String(row.gateway_payment_id) : null,
    amount: asNumber(row.amount),
    currency: String(row.currency ?? 'INR'),
    status: String(row.status) as PaymentStatus,
    method: row.method ? String(row.method) : null,
    receipt: row.receipt ? String(row.receipt) : null,
    testMode: asNumber(row.test_mode) === 1,
    signatureVerified: asNumber(row.signature_verified) === 1,
    failureReason: row.failure_reason ? String(row.failure_reason) : null,
    refundedAmount: asNumber(row.refunded_amount),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
    paidAt: row.paid_at == null ? null : asNumber(row.paid_at),
  };
}

export async function createTransaction(params: {
  eventId: string;
  viewerId: string | null;
  gateway: string;
  gatewayOrderId: string | null;
  amount: number;
  currency: string;
  receipt: string;
  testMode: boolean;
  status?: PaymentStatus;
}): Promise<PaymentTransaction> {
  const id = newId();
  const timestamp = now();
  await db.query(
    `INSERT INTO payment_transactions
      (id, event_id, viewer_id, gateway, gateway_order_id, amount, currency, status, receipt, test_mode, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      params.eventId,
      params.viewerId,
      params.gateway,
      params.gatewayOrderId,
      params.amount,
      params.currency,
      params.status ?? 'created',
      params.receipt,
      params.testMode ? 1 : 0,
      timestamp,
      timestamp,
    ],
  );
  const created = await getTransactionById(id);
  if (!created) throw new Error('Transaction creation failed');
  return created;
}

export async function getTransactionById(id: string): Promise<PaymentTransaction | null> {
  const result = await db.query('SELECT * FROM payment_transactions WHERE id = ? LIMIT 1', [id]);
  return result.rows[0] ? mapTransaction(result.rows[0]) : null;
}

export async function getTransactionByOrderId(gateway: string, orderId: string): Promise<PaymentTransaction | null> {
  const result = await db.query(
    'SELECT * FROM payment_transactions WHERE gateway = ? AND gateway_order_id = ? ORDER BY created_at DESC LIMIT 1',
    [gateway, orderId],
  );
  return result.rows[0] ? mapTransaction(result.rows[0]) : null;
}

export async function getTransactionByPaymentId(gateway: string, paymentId: string): Promise<PaymentTransaction | null> {
  const result = await db.query(
    'SELECT * FROM payment_transactions WHERE gateway = ? AND gateway_payment_id = ? ORDER BY created_at DESC LIMIT 1',
    [gateway, paymentId],
  );
  return result.rows[0] ? mapTransaction(result.rows[0]) : null;
}

export async function updateTransaction(
  id: string,
  patch: Partial<{
    status: PaymentStatus;
    gatewayPaymentId: string | null;
    method: string | null;
    signatureVerified: boolean;
    failureReason: string | null;
    refundedAmount: number;
    paidAt: number | null;
    viewerId: string | null;
  }>,
): Promise<void> {
  const fields: string[] = [];
  const values: Array<string | number | null> = [];
  const set = (column: string, value: string | number | null): void => {
    fields.push(`${column} = ?`);
    values.push(value);
  };
  if (patch.status !== undefined) set('status', patch.status);
  if (patch.gatewayPaymentId !== undefined) set('gateway_payment_id', patch.gatewayPaymentId);
  if (patch.method !== undefined) set('method', patch.method);
  if (patch.signatureVerified !== undefined) set('signature_verified', patch.signatureVerified ? 1 : 0);
  if (patch.failureReason !== undefined) set('failure_reason', patch.failureReason);
  if (patch.refundedAmount !== undefined) set('refunded_amount', patch.refundedAmount);
  if (patch.paidAt !== undefined) set('paid_at', patch.paidAt);
  if (patch.viewerId !== undefined) set('viewer_id', patch.viewerId);
  fields.push('updated_at = ?');
  values.push(now());
  values.push(id);
  await db.query(`UPDATE payment_transactions SET ${fields.join(', ')} WHERE id = ?`, values);
}

export async function listTransactions(
  params: { eventId?: string; status?: string; limit?: number; offset?: number } = {},
): Promise<{ transactions: PaymentTransaction[]; total: number }> {
  const limit = Math.min(params.limit ?? 50, 200);
  const offset = params.offset ?? 0;
  const clauses: string[] = [];
  const values: Array<string | number> = [];
  if (params.eventId) {
    clauses.push('event_id = ?');
    values.push(params.eventId);
  }
  if (params.status) {
    clauses.push('status = ?');
    values.push(params.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = await db.query(
    `SELECT * FROM payment_transactions ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    [...values, limit, offset],
  );
  const totalRow = await db.query<{ total: number }>(
    `SELECT COUNT(*) AS total FROM payment_transactions ${where}`,
    values,
  );
  return { transactions: rows.rows.map(mapTransaction), total: asNumber(totalRow.rows[0]?.total) };
}

export interface RevenueStats {
  paidViewers: number;
  successfulPayments: number;
  revenueMinor: number;
  pendingPayments: number;
  failedPayments: number;
  refundedAmountMinor: number;
}

export async function revenueStats(eventId?: string): Promise<RevenueStats> {
  const where = eventId ? 'WHERE event_id = ?' : '';
  const values = eventId ? [eventId] : [];
  const rows = await db.query(
    `SELECT
       SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid_count,
       SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END) AS revenue,
       SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
       SUM(refunded_amount) AS refunded
     FROM payment_transactions ${where}`,
    values,
  );
  const row = rows.rows[0] ?? {};
  return {
    paidViewers: asNumber(row.paid_count),
    successfulPayments: asNumber(row.paid_count),
    revenueMinor: asNumber(row.revenue),
    pendingPayments: asNumber(row.pending_count),
    failedPayments: asNumber(row.failed_count),
    refundedAmountMinor: asNumber(row.refunded),
  };
}

/* Webhook idempotency --------------------------------------------------------- */

export async function hasProcessedWebhook(gateway: string, gatewayEventId: string): Promise<boolean> {
  const result = await db.query(
    'SELECT 1 AS ok FROM webhook_events WHERE gateway = ? AND gateway_event_id = ? LIMIT 1',
    [gateway, gatewayEventId],
  );
  return result.rows.length > 0;
}

export async function recordWebhook(
  gateway: string,
  gatewayEventId: string,
  eventType: string,
  payload: unknown,
): Promise<void> {
  await db.query(
    'INSERT INTO webhook_events (id, gateway, gateway_event_id, event_type, payload, processed_at) VALUES (?, ?, ?, ?, ?, ?)',
    [newId(), gateway, gatewayEventId, eventType, JSON.stringify(payload), now()],
  );
}

/* Viewer access ---------------------------------------------------------------- */

export interface ViewerAccess {
  id: string;
  eventId: string;
  viewerId: string;
  paymentId: string | null;
  source: string;
  grantedAt: number;
  revokedAt: number | null;
  revokedBy: string | null;
  revokeReason: string | null;
}

function mapAccess(row: Record<string, any>): ViewerAccess {
  return {
    id: String(row.id),
    eventId: String(row.event_id),
    viewerId: String(row.viewer_id),
    paymentId: row.payment_id ? String(row.payment_id) : null,
    source: String(row.source ?? 'payment'),
    grantedAt: asNumber(row.granted_at),
    revokedAt: row.revoked_at == null ? null : asNumber(row.revoked_at),
    revokedBy: row.revoked_by ? String(row.revoked_by) : null,
    revokeReason: row.revoke_reason ? String(row.revoke_reason) : null,
  };
}

export async function grantAccess(params: {
  eventId: string;
  viewerId: string;
  paymentId: string | null;
  source: 'payment' | 'manual';
}): Promise<ViewerAccess> {
  const existing = await getAccess(params.eventId, params.viewerId);
  const timestamp = now();
  if (existing) {
    await db.query(
      'UPDATE viewer_access SET revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL, payment_id = ?, source = ?, granted_at = ? WHERE id = ?',
      [params.paymentId, params.source, timestamp, existing.id],
    );
    const updated = await getAccess(params.eventId, params.viewerId);
    if (!updated) throw new Error('Access grant failed');
    return updated;
  }
  const id = newId();
  await db.query(
    'INSERT INTO viewer_access (id, event_id, viewer_id, payment_id, source, granted_at) VALUES (?, ?, ?, ?, ?, ?)',
    [id, params.eventId, params.viewerId, params.paymentId, params.source, timestamp],
  );
  return {
    id,
    eventId: params.eventId,
    viewerId: params.viewerId,
    paymentId: params.paymentId,
    source: params.source,
    grantedAt: timestamp,
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
  };
}

export async function getAccess(eventId: string, viewerId: string): Promise<ViewerAccess | null> {
  const result = await db.query('SELECT * FROM viewer_access WHERE event_id = ? AND viewer_id = ? LIMIT 1', [
    eventId,
    viewerId,
  ]);
  return result.rows[0] ? mapAccess(result.rows[0]) : null;
}

export async function getAccessByPaymentId(paymentId: string): Promise<ViewerAccess | null> {
  const result = await db.query('SELECT * FROM viewer_access WHERE payment_id = ? LIMIT 1', [paymentId]);
  return result.rows[0] ? mapAccess(result.rows[0]) : null;
}

export async function revokeAccess(
  eventId: string,
  viewerId: string,
  revokedBy: string,
  reason: string,
): Promise<boolean> {
  const result = await db.query(
    'UPDATE viewer_access SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE event_id = ? AND viewer_id = ? AND revoked_at IS NULL',
    [now(), revokedBy, reason, eventId, viewerId],
  );
  return result.rowCount > 0;
}

export async function revokeAccessByPayment(paymentId: string, revokedBy: string, reason: string): Promise<boolean> {
  const result = await db.query(
    'UPDATE viewer_access SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE payment_id = ? AND revoked_at IS NULL',
    [now(), revokedBy, reason, paymentId],
  );
  return result.rowCount > 0;
}

export async function listAccess(
  eventId: string,
  params: { limit?: number; offset?: number } = {},
): Promise<{ access: ViewerAccess[]; total: number }> {
  const limit = Math.min(params.limit ?? 50, 200);
  const offset = params.offset ?? 0;
  const rows = await db.query('SELECT * FROM viewer_access WHERE event_id = ? ORDER BY granted_at DESC LIMIT ? OFFSET ?', [
    eventId,
    limit,
    offset,
  ]);
  const totalRow = await db.query<{ total: number }>('SELECT COUNT(*) AS total FROM viewer_access WHERE event_id = ?', [
    eventId,
  ]);
  return { access: rows.rows.map(mapAccess), total: asNumber(totalRow.rows[0]?.total) };
}

export function describeWebhookPayload(payload: unknown): Record<string, unknown> {
  return parseJson<Record<string, unknown>>(
    typeof payload === 'string' ? payload : JSON.stringify(payload ?? {}),
    {},
  );
}
