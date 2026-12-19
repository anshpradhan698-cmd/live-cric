/**
 * Payments and paid access.
 *
 * Access is granted only after server-side verification: either the signed
 * browser callback is validated against the gateway secret, or a signed
 * webhook is processed. Both paths converge on `settlePaid`, which is
 * idempotent (a transaction that is already `paid` never grants twice).
 */
import { baseUrl } from '../config/env';
import { getGateway, gatewayStatus, getSandboxGateway, assertValidAmount } from '../payments/gateways';
import * as paymentRepo from '../models/paymentRepo';
import * as eventRepo from '../models/eventRepo';
import { getBooleanSetting } from '../models/settingsRepo';
import { writeAudit } from '../models/auditRepo';
import { db, newId } from '../database/client';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../middleware/errors';

export interface CheckoutSession {
  event: { id: string; slug: string; title: string; description: string; priceAmount: number; currency: string; status: string };
  order: {
    orderId: string;
    amountMinor: number;
    currency: string;
    keyId: string | null;
    gateway: string;
    testMode: boolean;
  };
  checkoutFields: Record<string, string>;
  viewerId: string;
  alreadyPaid: boolean;
  free: boolean;
}

export function gatewayInfo(): ReturnType<typeof gatewayStatus> {
  return gatewayStatus();
}

async function assertPurchasable(event: eventRepo.BroadcastEvent): Promise<void> {
  const shutdown = await getBooleanSetting('emergency_shutdown');
  if (shutdown) throw new ApiError(503, 'Platform is temporarily unavailable', 'shutdown');
  if (shutdown) throw forbidden('Platform is temporarily unavailable');
  if (!event.enabled || event.status === 'archived') throw notFound('Event is not available');
  if (event.status === 'draft') throw notFound('Event is not published yet');
  if (event.status === 'ended') throw conflict('This event has ended', 'event_ended');
  const allow = await getBooleanSetting('allow_new_checkouts');
  if (!allow) throw forbidden('Checkout is currently disabled by the owner');
}

async function findOpenTransaction(eventId: string, viewerId: string): Promise<paymentRepo.PaymentTransaction | null> {
  const result = await db.query(
    `SELECT id FROM payment_transactions
      WHERE event_id = ? AND viewer_id = ? AND status IN ('created', 'pending')
        AND gateway_order_id IS NOT NULL
      ORDER BY created_at DESC LIMIT 1`,
    [eventId, viewerId],
  );
  const id = result.rows[0]?.id;
  if (!id) return null;
  return paymentRepo.getTransactionById(String(id));
}

export async function createCheckout(params: {
  slug: string;
  viewerId: string;
  ip: string;
  userAgent: string;
}): Promise<CheckoutSession> {
  // Checkout links use the event's checkout token; also accept the public slug.
  const event = (await eventRepo.getEventBySlug(params.slug)) ?? (await eventRepo.getEventByCheckoutToken(params.slug));
  if (!event) throw notFound('Event not found');
  await assertPurchasable(event);

  const existingAccess = await paymentRepo.getAccess(event.id, params.viewerId);
  if (existingAccess && !existingAccess.revokedAt) {
    return {
      event: publicEventShape(event),
      order: { orderId: '', amountMinor: event.priceAmount, currency: event.currency, keyId: null, gateway: getGateway().name, testMode: getGateway().testMode },
      checkoutFields: {},
      viewerId: params.viewerId,
      alreadyPaid: true,
      free: event.priceAmount === 0,
    };
  }

  if (event.priceAmount === 0) {
    await paymentRepo.grantAccess({ eventId: event.id, viewerId: params.viewerId, paymentId: null, source: 'manual' });
    await writeAudit({
      actor: 'viewer',
      action: 'free_access_granted',
      targetType: 'event',
      targetId: event.id,
      ip: params.ip,
      userAgent: params.userAgent,
      meta: { viewerId: params.viewerId },
    });
    return {
      event: publicEventShape(event),
      order: { orderId: '', amountMinor: 0, currency: event.currency, keyId: null, gateway: getGateway().name, testMode: getGateway().testMode },
      checkoutFields: {},
      viewerId: params.viewerId,
      alreadyPaid: true,
      free: true,
    };
  }

  assertValidAmount(event.priceAmount);
  const gateway = getGateway();

  const open = await findOpenTransaction(event.id, params.viewerId);
  if (open && open.gateway === gateway.name && open.gatewayOrderId) {
    return {
      event: publicEventShape(event),
      order: {
        orderId: open.gatewayOrderId,
        amountMinor: open.amount,
        currency: open.currency,
        keyId: gateway.name === 'razorpay' ? (gateway.testMode ? 'rzp_test_placeholder' : null) : null,
        gateway: gateway.name,
        testMode: open.testMode,
      },
      checkoutFields: {},
      viewerId: params.viewerId,
      alreadyPaid: false,
      free: false,
    };
  }

  const txId = newId();
  const receipt = `ev_${event.slug}_${txId.slice(0, 12)}`;
  const order = await gateway.createOrder({
    amountMinor: event.priceAmount,
    currency: event.currency,
    receipt,
    notes: { eventId: event.id, slug: event.slug, viewerId: params.viewerId },
  });

  await paymentRepo.createTransaction({
    eventId: event.id,
    viewerId: params.viewerId,
    gateway: order.gateway,
    gatewayOrderId: order.orderId,
    amount: order.amountMinor,
    currency: order.currency,
    receipt,
    testMode: order.testMode,
    status: 'created',
  });

  return {
    event: publicEventShape(event),
    order: {
      orderId: order.orderId,
      amountMinor: order.amountMinor,
      currency: order.currency,
      keyId: order.keyId,
      gateway: order.gateway,
      testMode: order.testMode,
    },
    checkoutFields: order.checkoutFields,
    viewerId: params.viewerId,
    alreadyPaid: false,
    free: false,
  };
}

function publicEventShape(event: eventRepo.BroadcastEvent): CheckoutSession['event'] {
  return {
    id: event.id,
    slug: event.slug,
    title: event.title,
    description: event.description,
    priceAmount: event.priceAmount,
    currency: event.currency,
    status: event.status,
  };
}

/**
 * Marks a transaction paid exactly once and grants access to its viewer.
 * Returns `false` when the order is unknown or the amount does not match.
 */
async function settlePaid(params: {
  gateway: string;
  orderId: string;
  paymentId: string | null;
  amountMinor: number | null;
  method: string | null;
  verified: boolean;
  source: 'callback' | 'webhook' | 'sandbox';
  ip?: string | null;
}): Promise<boolean> {
  const tx = await paymentRepo.getTransactionByOrderId(params.gateway, params.orderId);
  if (!tx) return false;
  if (params.amountMinor !== null && params.amountMinor !== tx.amount) {
    await paymentRepo.updateTransaction(tx.id, { status: 'failed', failureReason: 'amount_mismatch' });
    return false;
  }
  if (tx.status === 'refunded') return false;

  if (tx.status !== 'paid') {
    await paymentRepo.updateTransaction(tx.id, {
      status: 'paid',
      gatewayPaymentId: params.paymentId,
      method: params.method,
      signatureVerified: params.verified,
      failureReason: null,
      paidAt: Date.now(),
    });
  }

  if (tx.viewerId) {
    const existing = await paymentRepo.getAccess(tx.eventId, tx.viewerId);
    if (!existing || existing.revokedAt || existing.paymentId !== tx.id) {
      await paymentRepo.grantAccess({ eventId: tx.eventId, viewerId: tx.viewerId, paymentId: tx.id, source: 'payment' });
    }
  }

  await writeAudit({
    actor: params.source === 'webhook' ? `gateway:${params.gateway}` : `viewer`,
    action: 'payment_settled',
    targetType: 'payment_transaction',
    targetId: tx.id,
    ip: params.ip ?? null,
    meta: { source: params.source, verified: params.verified, orderId: params.orderId, paymentId: params.paymentId },
  });
  return true;
}

/** Browser callback path: signature always verified server-side. */
export async function confirmCheckout(params: {
  orderId: string;
  paymentId: string;
  signature: string;
  viewerId: string;
  ip: string;
  userAgent: string;
}): Promise<{ granted: boolean }> {
  const gateway = getGateway();
  const tx = await paymentRepo.getTransactionByOrderId(gateway.name, params.orderId);
  if (!tx) throw notFound('Unknown payment order');
  if (tx.viewerId !== params.viewerId) throw forbidden('This order belongs to another viewer');

  if (!gateway.verifyCheckoutSignature(params.orderId, params.paymentId, params.signature)) {
    await writeAudit({
      actor: 'viewer',
      action: 'payment_signature_invalid',
      targetType: 'payment_transaction',
      targetId: tx.id,
      ip: params.ip,
      userAgent: params.userAgent,
    });
    throw new ApiError(400, 'Payment signature verification failed', 'signature_invalid');
  }

  const ok = await settlePaid({
    gateway: gateway.name,
    orderId: params.orderId,
    paymentId: params.paymentId,
    amountMinor: null,
    method: null,
    verified: true,
    source: 'callback',
    ip: params.ip,
  });
  if (!ok) throw conflict('Payment could not be settled', 'settle_failed');
  return { granted: true };
}

/** Server-to-server webhook path. Returns whether the payload was accepted. */
export async function processWebhook(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  ip: string,
): Promise<{ ok: boolean; duplicate?: boolean; ignored?: boolean }> {
  const gateway = getGateway();
  const result = gateway.verifyWebhook(rawBody, headers);
  if (!result.valid) throw new ApiError(400, 'Invalid webhook signature', 'webhook_invalid');

  const eventId = result.eventId || `${result.type || 'event'}:${result.orderId || result.paymentId || Date.now()}`;
  if (await paymentRepo.hasProcessedWebhook(gateway.name, eventId)) {
    return { ok: true, duplicate: true };
  }
  await paymentRepo.recordWebhook(gateway.name, eventId, result.type || 'unknown', JSON.parse(rawBody.toString('utf8') || '{}'));

  const orderId = result.orderId;
  if (!orderId) return { ok: true, ignored: true };
  const tx = await paymentRepo.getTransactionByOrderId(gateway.name, orderId);
  if (!tx) return { ok: true, ignored: true };

  const type = (result.type || '').toLowerCase();
  const status = (result.status || '').toLowerCase();

  if (type.includes('refund') || status === 'refunded') {
    const verifiedRefund = result.amountMinor !== null && result.amountMinor > tx.refundedAmount ? result.amountMinor : tx.amount;
    await paymentRepo.updateTransaction(tx.id, { status: 'refunded', refundedAmount: Math.min(verifiedRefund, tx.amount) });
    await paymentRepo.revokeAccessByPayment(tx.id, `gateway:${gateway.name}`, 'payment_refunded');
    await writeAudit({
      actor: `gateway:${gateway.name}`,
      action: 'payment_refunded',
      targetType: 'payment_transaction',
      targetId: tx.id,
      ip,
      meta: { webhookType: result.type },
    });
  } else if (status === 'failed' || type.includes('failed')) {
    if (tx.status !== 'paid') {
      await paymentRepo.updateTransaction(tx.id, { status: 'failed', failureReason: result.reason || 'gateway_failed' });
    }
    await writeAudit({
      actor: `gateway:${gateway.name}`,
      action: 'payment_failed',
      targetType: 'payment_transaction',
      targetId: tx.id,
      ip,
      meta: { webhookType: result.type, reason: result.reason },
    });
  } else if (status === 'captured' || status === 'paid' || status === 'authorized' || type.includes('captured')) {
    const settled = await settlePaid({
      gateway: gateway.name,
      orderId,
      paymentId: result.paymentId,
      amountMinor: result.amountMinor,
      method: result.method,
      verified: true,
      source: 'webhook',
      ip,
    });
    if (!settled && tx.status !== 'paid') {
      await writeAudit({
        actor: `gateway:${gateway.name}`,
        action: 'payment_settle_rejected',
        targetType: 'payment_transaction',
        targetId: tx.id,
        ip,
        meta: { webhookType: result.type, amountMinor: result.amountMinor },
      });
    }
  } else {
    await paymentRepo.updateTransaction(tx.id, { status: 'pending', gatewayPaymentId: result.paymentId ?? tx.gatewayPaymentId });
  }

  return { ok: true };
}

/** TEST MODE only: completes a simulated order. Refuses when Razorpay is live. */
export async function completeSandboxCheckout(params: { orderId: string; viewerId: string; ip: string }): Promise<{ granted: boolean }> {
  const sandbox = getSandboxGateway();
  if (!sandbox || getGateway().name !== 'sandbox') {
    throw forbidden('Simulated checkout is only available in test mode');
  }
  const tx = await paymentRepo.getTransactionByOrderId('sandbox', params.orderId);
  if (!tx) throw notFound('Unknown test order');
  if (tx.viewerId !== params.viewerId) throw forbidden('This order belongs to another viewer');
  if (!tx.testMode) throw forbidden('Not a test-mode transaction');
  const ok = await settlePaid({
    gateway: 'sandbox',
    orderId: params.orderId,
    paymentId: `sbx_${tx.id.slice(0, 12)}`,
    amountMinor: tx.amount,
    method: 'test_mode',
    verified: false,
    source: 'sandbox',
    ip: params.ip,
  });
  if (!ok) throw conflict('Payment could not be settled', 'settle_failed');
  return { granted: true };
}

export async function refundTransaction(params: { transactionId: string; actor: string; ip: string }): Promise<void> {
  const tx = await paymentRepo.getTransactionById(params.transactionId);
  if (!tx) throw notFound('Transaction not found');
  if (tx.status !== 'paid') throw badRequest(`Only paid transactions can be refunded (current: ${tx.status})`);
  if (!tx.gatewayPaymentId) throw badRequest('Transaction has no gateway payment id');

  const gateway = getGateway();
  const refund = await gateway.refund(tx.gatewayPaymentId, tx.amount - tx.refundedAmount);
  await paymentRepo.updateTransaction(tx.id, {
    status: 'refunded',
    refundedAmount: tx.amount,
    failureReason: null,
  });
  await paymentRepo.revokeAccessByPayment(tx.id, params.actor, 'payment_refunded');
  await writeAudit({
    actor: params.actor,
    action: 'payment_refunded_by_owner',
    targetType: 'payment_transaction',
    targetId: tx.id,
    ip: params.ip,
    meta: { refundId: refund.refundId, status: refund.status },
  });
}

export async function revokeViewerAccess(params: {
  eventId: string;
  viewerId: string;
  actor: string;
  reason: string;
  ip: string;
}): Promise<boolean> {
  const changed = await paymentRepo.revokeAccess(params.eventId, params.viewerId, params.actor, params.reason);
  if (changed) {
    await writeAudit({
      actor: params.actor,
      action: 'viewer_access_revoked',
      targetType: 'viewer_access',
      targetId: `${params.eventId}:${params.viewerId}`,
      ip: params.ip,
      meta: { reason: params.reason },
    });
  }
  return changed;
}

export async function grantViewerAccess(params: {
  eventId: string;
  viewerId: string;
  actor: string;
  ip: string;
}): Promise<void> {
  await paymentRepo.grantAccess({ eventId: params.eventId, viewerId: params.viewerId, paymentId: null, source: 'manual' });
  await writeAudit({
    actor: params.actor,
    action: 'viewer_access_granted_manually',
    targetType: 'viewer_access',
    targetId: `${params.eventId}:${params.viewerId}`,
    ip: params.ip,
  });
}

export function checkoutUrlForEvent(event: { checkoutToken: string }, origin?: string): string {
  return `${baseUrl(origin)}/pay/${event.checkoutToken}`;
}

export function eventUrl(event: { slug: string }, origin?: string): string {
  return `${baseUrl(origin)}/live/${event.slug}`;
}
