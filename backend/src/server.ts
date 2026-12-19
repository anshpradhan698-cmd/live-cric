/**
 * HTTP server: API routers + static HTML frontend on 0.0.0.0:$PORT.
 * One process serves the owner admin panel, public viewer pages, APIs,
 * payment webhooks and the built-in development stream relay.
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import { env } from './config/env';

const frontendRoot = path.join(env.rootDir, 'frontend');
const publicRoot = path.join(frontendRoot, 'public');
import { initDatabase, getDialect, closeDatabase } from './database/client';
import { runMigrations } from './database/migrate';
import { closeCache, cacheBackendName } from './services/cache';
import { errorHandler, ApiError, notFound } from './middleware/errors';
import { rateLimit } from './middleware/rateLimit';
import { clientIp } from './middleware/auth';
import authRoutes from './routes/auth';
import adminRoutes from './routes/admin';
import publicRoutes from './routes/public';
import webhookRoutes from './routes/webhooks';

async function main(): Promise<void> {
  const dialect = await initDatabase();
  await runMigrations(dialect);
  console.log(`[db] ready (${getDialect()}), cache: ${cacheBackendName()}`);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(cookieParser());

  // Security headers (external CSS/JS only; no inline scripts or styles).
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self), fullscreen=(self), picture-in-picture=(self)');
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self' https://checkout.razorpay.com",
        "style-src 'self'",
        "img-src 'self' data: blob: https:",
        "media-src 'self' blob: data: https:",
        "connect-src 'self' blob: https: wss:",
        'frame-src https://api.razorpay.com https://checkout.razorpay.com https://*.razorpay.com',
        "font-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self' https://api.razorpay.com https://checkout.razorpay.com",
        "frame-ancestors 'none'",
      ].join('; '),
    );
    if (env.nodeEnv === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => {
      if (req.path.startsWith('/api/') && !req.path.includes('/stream') && !req.path.includes('/heartbeat')) {
        const ms = Date.now() - started;
        if (ms > 1500 || res.statusCode >= 500) console.log(`[http] ${req.method} ${req.path} -> ${res.statusCode} (${ms}ms)`);
      }
    });
    next();
  });

  // Webhooks must see the raw body: mount before the JSON parser.
  app.use('/api/webhooks', webhookRoutes);

  app.use(express.json({ limit: '512kb' }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, db: getDialect(), cache: cacheBackendName(), time: Date.now() });
  });

  app.use('/api/auth', rateLimit({ key: (req: express.Request) => 'auth:' + clientIp(req), limit: 240, windowSeconds: 60 }), authRoutes);
  app.use('/api/admin', rateLimit({ key: (req: express.Request) => 'admin:' + clientIp(req), limit: 1200, windowSeconds: 60 }), adminRoutes);
  app.use('/api/public', publicRoutes);
  app.use('/api/webhooks', webhookRoutes);

  app.use('/api', (_req, _res, next) => next(notFound('API endpoint not found')));

  // ---- Static frontend (HTML + external CSS/JS only) ----
  const assetsDir = path.join(frontendRoot, 'assets');
  app.use('/assets', express.static(assetsDir, { maxAge: env.nodeEnv === 'production' ? '1h' : 0, etag: true }));
  app.use('/admin', express.static(path.join(frontendRoot, 'admin'), { extensions: ['html'], maxAge: 0 }));
  app.get('/live/:slug', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(publicRoot, 'event.html'));
  });
  app.get('/pay/:slug', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(publicRoot, 'payment.html'));
  });
  app.use(express.static(publicRoot, { extensions: ['html'], maxAge: 0, index: 'index.html' }));

  // Friendly root-level links.
  app.get('/admin.html', (_req, res) => res.redirect(302, '/admin/dashboard.html'));
  app.get('/admin/', (_req, res) => res.redirect(302, '/admin/dashboard.html'));

  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api/') && !path.extname(req.path)) {
      res.status(404).sendFile(path.join(publicRoot, 'event.html'));
      return;
    }
    next();
  });

  app.use(errorHandler as express.ErrorRequestHandler);

  const server = app.listen(env.port, '0.0.0.0', () => {
    console.log(`[server] listening on http://0.0.0.0:${env.port} (node ${process.version}, ${env.nodeEnv})`);
  });

  const shutdown = async (signal: string) => {
    console.log(`[server] ${signal} received, shutting down`);
    server.close(async () => {
      await closeCache().catch(() => undefined);
      await closeDatabase().catch(() => undefined);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 8000).unref();
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((error) => {
  console.error('[server] fatal startup error:', error instanceof ApiError ? error.message : error);
  process.exit(1);
});
