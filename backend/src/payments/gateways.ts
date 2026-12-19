/**
 * Payment gateway adapter layer.
 *
 * The platform never trusts frontend payment success signals: every access
 * grant flows from a server-verified signature or webhook. Switching providers
 * only requires implementing `GatewayAdapter` and registering it below.
 */
import { env } from '../config/env';
import { hmacBase64Url, hmacHex, hmacSha256Hex, constantTimeEqual, randomToken } from '../security/crypto';
import { ApiError, badRequest } from '../middleware/errors';

export interface OrderRequest {
  amountMinor: number;
  currency: string;
  receipt: string;
  notes: Record<string, string>;
}

export interface OrderResult {
  orderId: string;
  amountMinor: number;
  currency: string;
  keyId: string | null;
  testMode: boolean;
  gateway: string;
  checkoutFields: Record<string, string>;
}

export interface WebhookResult {
  valid: boolean;
  eventId: string | null;
  type: string | null;
  orderId: string | null;
  paymentId: string | null;
  amountMinor: number | null;
  method: string | null;
  status: string | null;
  reason: string | null;
}

export interface GatewayAdapter {
  name: string;
  testMode: boolean;
  isConfigured(): boolean;
  createOrder(request: OrderRequest): Promise<OrderResult>;
  /** Verify the browser-side success callback signature. */
  verifyCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean;
  /** Verify a server-to-server webhook payload. */
  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): WebhookResult;
  refund(paymentId: string, amountMinor: number): Promise<{ refundId: string; status: string }>;
}

function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

function header(headers: Record<string, string | string[] | undefined>, name: string): string {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] || '' : value || '';
}

class RazorpayGateway implements GatewayAdapter {
  name = 'razorpay';
  testMode = false;

  isConfigured(): boolean {
    return env.razorpay.configured;
  }

  private ensureConfigured(): void {
    if (!this.isConfigured()) {
      throw new ApiError(
        503,
        'Razorpay is not configured. Add RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET.',
        'gateway_unconfigured',
      );
    }
  }

  async createOrder(request: OrderRequest): Promise<OrderResult> {
    this.ensureConfigured();
    const response = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: basicAuth(env.razorpay.keyId, env.razorpay.keySecret),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: request.amountMinor,
        currency: request.currency,
        receipt: request.receipt,
        notes: request.notes,
        payment_capture: 1,
      }),
    });
    const payload: any = await response.json().catch(() => ({}));
    if (!response.ok || !payload?.id) {
      throw new ApiError(502, `Razorpay order creation failed: ${payload?.error?.description ?? response.status}`, 'gateway_error');
    }
    return {
      orderId: String(payload.id),
      amountMinor: request.amountMinor,
      currency: request.currency,
      keyId: env.razorpay.keyId,
      testMode: false,
      gateway: 'razorpay',
      checkoutFields: {},
    };
  }

  verifyCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean {
    if (!this.isConfigured() || !signature) return false;
    const expected = hmacHex(env.razorpay.keySecret, `${orderId}|${paymentId}`);
    return constantTimeEqual(expected, signature);
  }

  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): WebhookResult {
    const invalid: WebhookResult = {
      valid: false, eventId: null, type: null, orderId: null, paymentId: null,
      amountMinor: null, method: null, status: null, reason: null,
    };
    if (!env.razorpay.webhookSecret) return invalid;
    const signature = header(headers, 'x-razorpay-signature');
    const expected = hmacSha256Hex(env.razorpay.webhookSecret, rawBody);
    if (!signature || !constantTimeEqual(expected, signature)) return invalid;

    let body: any;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return invalid;
    }
    const payment = body?.payload?.payment?.entity ?? {};
    return {
      valid: true,
      eventId: header(headers, 'x-razorpay-event-id') || String(body?.id ?? '') || null,
      type: body?.event ? String(body.event) : null,
      orderId: payment?.order_id ? String(payment.order_id) : null,
      paymentId: payment?.id ? String(payment.id) : null,
      amountMinor: typeof payment?.amount === 'number' ? payment.amount : null,
      method: payment?.method ? String(payment.method) : null,
      status: payment?.status ? String(payment.status) : null,
      reason: payment?.error_description ? String(payment.error_description) : null,
    };
  }

  async refund(paymentId: string, amountMinor: number): Promise<{ refundId: string; status: string }> {
    this.ensureConfigured();
    const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/refund`, {
      method: 'POST',
      headers: {
        Authorization: basicAuth(env.razorpay.keyId, env.razorpay.keySecret),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ amount: amountMinor, speed: 'normal' }),
    });
    const payload: any = await response.json().catch(() => ({}));
    if (!response.ok || !payload?.id) {
      throw new ApiError(502, `Razorpay refund failed: ${payload?.error?.description ?? response.status}`, 'gateway_error');
    }
    return { refundId: String(payload.id), status: String(payload.status ?? 'created') };
  }
}

/**
 * SIMULATED gateway. Only used when no real gateway credentials are present or
 * when PAYMENT_PROVIDER=sandbox is set explicitly. Every API response and UI
 * surface labels these payments as test mode; it must never be used with real
 * money expectations.
 */
class SandboxGateway implements GatewayAdapter {
  name = 'sandbox';
  testMode = true;

  isConfigured(): boolean {
    return true;
  }

  async createOrder(request: OrderRequest): Promise<OrderResult> {
    return {
      orderId: `sbx_${randomToken(12)}`,
      amountMinor: request.amountMinor,
      currency: request.currency,
      keyId: null,
      testMode: true,
      gateway: 'sandbox',
      checkoutFields: {},
    };
  }

  verifyCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean {
    return signature === this.simulatedSignature(orderId, paymentId);
  }

  simulatedSignature(orderId: string, paymentId: string): string {
    return hmacBase64Url(env.appSecret, `sandbox|${orderId}|${paymentId}`).slice(0, 24);
  }

  verifyWebhook(rawBody: Buffer, _headers: Record<string, string | string[] | undefined>): WebhookResult {
    // Sandbox has no external webhook; server-side completion uses
    // `paymentService.completeSandboxPayment` instead.
    let body: any = {};
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return {
        valid: false, eventId: null, type: null, orderId: null, paymentId: null,
        amountMinor: null, method: null, status: null, reason: null,
      };
    }
    return {
      valid: false,
      eventId: body?.eventId ?? null,
      type: 'sandbox.noop',
      orderId: body?.orderId ?? null,
      paymentId: body?.paymentId ?? null,
      amountMinor: null,
      method: null,
      status: null,
      reason: null,
    };
  }

  async refund(_paymentId: string, _amountMinor: number): Promise<{ refundId: string; status: string }> {
    return { refundId: `sbxrf_${randomToken(8)}`, status: 'processed' };
  }
}

let activeGateway: GatewayAdapter | null = null;

export function getGateway(): GatewayAdapter {
  if (activeGateway) return activeGateway;
  const razorpay = new RazorpayGateway();
  if (env.paymentProvider === 'sandbox') {
    activeGateway = new SandboxGateway();
  } else if (razorpay.isConfigured()) {
    activeGateway = razorpay;
  } else {
    // No credentials: fall back to the clearly-labelled simulated gateway so
    // the full payment/access flow remains testable end to end.
    activeGateway = new SandboxGateway();
  }
  return activeGateway;
}

export function resetGatewayForTests(): void {
  activeGateway = null;
}

export function gatewayStatus(): {
  provider: string;
  testMode: boolean;
  razorpayConfigured: boolean;
  realPaymentsEnabled: boolean;
  message: string;
} {
  const gateway = getGateway();
  return {
    provider: gateway.name,
    testMode: gateway.testMode,
    razorpayConfigured: env.razorpay.configured,
    realPaymentsEnabled: !gateway.testMode,
    message: gateway.testMode
      ? 'TEST MODE: simulated payments. Add Razorpay keys to accept real UPI/card/netbanking payments.'
      : 'Razorpay live: UPI, cards and net banking are verified via server-side webhooks.',
  };
}

export function assertValidAmount(amountMinor: number): void {
  if (!Number.isInteger(amountMinor) || amountMinor < 0) {
    throw badRequest('Price must be a non-negative integer amount in paise');
  }
}

export function getSandboxGateway(): SandboxGateway | null {
  const gateway = getGateway();
  return gateway instanceof SandboxGateway ? gateway : null;
}
