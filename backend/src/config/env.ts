import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config();

const rootDir = path.resolve(__dirname, '../../..');

function bool(value: string | undefined, fallback = false): boolean {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function int(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const dataDir = path.resolve(rootDir, process.env.DATA_DIR || 'data');
fs.mkdirSync(dataDir, { recursive: true });

/** Signing secret: env value, or a generated secret persisted with 0600 perms. */
function resolveAppSecret(): string {
  const fromEnv = (process.env.APP_SECRET || '').trim();
  if (fromEnv.length >= 32) return fromEnv;
  const secretFile = path.join(dataDir, '.secret');
  try {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {
    /* not created yet */
  }
  const generated = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(secretFile, generated, { mode: 0o600 });
  return generated;
}

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  isTest: process.env.NODE_ENV === 'test',
  rootDir,
  port: int(process.env.PORT, 3000),
  host: process.env.HOST || '0.0.0.0',
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),
  appSecret: resolveAppSecret(),
  dataDir,
  uploadsDir: path.join(dataDir, 'uploads'),
  streamDir: path.join(dataDir, 'streams'),
  databaseUrl: process.env.DATABASE_URL || '',
  redisUrl: process.env.REDIS_URL || '',
  adminSessionIdleMinutes: int(process.env.ADMIN_SESSION_IDLE_MINUTES, 30),
  adminSessionAbsoluteHours: int(process.env.ADMIN_SESSION_ABSOLUTE_HOURS, 8),
  maxUploadMb: int(process.env.MAX_UPLOAD_MB, 512),
  paymentProvider: (process.env.PAYMENT_PROVIDER || 'razorpay').toLowerCase(),
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
    get configured() {
      return Boolean(this.keyId && this.keySecret && this.webhookSecret);
    },
  },
  streamProvider: (process.env.STREAM_PROVIDER || 'auto').toLowerCase(),
  mux: {
    tokenId: process.env.MUX_TOKEN_ID || '',
    tokenSecret: process.env.MUX_TOKEN_SECRET || '',
    signingKeyId: process.env.MUX_SIGNING_KEY_ID || '',
    signingKeyPrivate: (process.env.MUX_SIGNING_KEY_PRIVATE || '').replace(/\\n/g, '\n'),
    get configured() {
      return Boolean(this.tokenId && this.tokenSecret);
    },
    get signingConfigured() {
      return Boolean(this.signingKeyId && this.signingKeyPrivate);
    },
  },
  cloudflare: {
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID || '',
    apiToken: process.env.CLOUDFLARE_STREAM_TOKEN || '',
    get configured() {
      return Boolean(this.accountId && this.apiToken);
    },
  },
  cookieSecure: bool(process.env.COOKIE_SECURE, process.env.NODE_ENV === 'production'),
};

fs.mkdirSync(env.uploadsDir, { recursive: true });
fs.mkdirSync(env.streamDir, { recursive: true });

export function baseUrl(fallbackOrigin?: string): string {
  if (env.publicBaseUrl) return env.publicBaseUrl;
  if (fallbackOrigin) return fallbackOrigin;
  return `http://localhost:${env.port}`;
}
