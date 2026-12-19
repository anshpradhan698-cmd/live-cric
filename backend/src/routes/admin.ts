/**
 * Owner-only administrative API. Every route is behind requireAdmin
 * (server-side session, sliding expiry and CSRF verification).
 */
import fs from 'node:fs';
import { Router } from 'express';
import express from 'express';
import multer from 'multer';
import { z } from 'zod';
import { env } from '../config/env';
import { clientIp, userAgentOf, requireAdmin } from '../middleware/auth';
import { requestOrigin } from '../middleware/viewer';
import { asyncHandler, badRequest, notFound } from '../middleware/errors';
import { syncRelaySidecar } from '../services/relayService';
import * as eventService from '../services/eventService';
import * as presence from '../services/presenceService';
import * as paymentService from '../services/paymentService';
import * as authService from '../services/authService';
import { streamingStatus } from '../streaming/providers';
import { getBooleanSetting, getNumberSetting } from '../models/settingsRepo';
import * as eventRepo from '../models/eventRepo';
import * as paymentRepo from '../models/paymentRepo';
import * as mediaRepo from '../models/mediaRepo';
import * as viewerRepo from '../models/viewerRepo';
import * as auditRepo from '../models/auditRepo';
import { SETTING_DEFAULTS, getAllSettings, setSetting } from '../models/settingsRepo';

const router = Router();
router.use(requireAdmin);

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    throw badRequest('Invalid request data', result.error.issues.map((issue) => issue.path.join('.') + ': ' + issue.message));
  }
  return result.data;
}

function actorOf(req: Parameters<typeof clientIp>[0]) {
  return {
    actor: (req as unknown as { admin?: { email: string } }).admin?.email ?? 'owner',
    ip: clientIp(req),
    userAgent: userAgentOf(req),
    origin: requestOrigin(req),
  };
}

function pagination(query: Record<string, unknown>, defaultLimit = 50): { limit: number; offset: number } {
  const limit = Math.min(Math.max(Number.parseInt(String(query.limit ?? defaultLimit), 10) || defaultLimit, 1), 200);
  const offset = Math.max(Number.parseInt(String(query.offset ?? '0'), 10) || 0, 0);
  return { limit, offset };
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.maxUploadMb * 1024 * 1024, files: 1 },
});

/* Overview ------------------------------------------------------------------- */

router.get('/overview', asyncHandler(async (req, res) => {
  const [{ events, total }, revenue, settings, audit] = await Promise.all([
    eventRepo.listEvents({ limit: 200 }),
    paymentRepo.revenueStats(),
    getAllSettings(),
    auditRepo.listAudit({ limit: 10 }),
  ]);
  const active = events.filter((e) => e.status === 'live' || e.status === 'paused');
  const counts = events.reduce<Record<string, number>>((acc, event) => {
    acc[event.status] = (acc[event.status] ?? 0) + 1;
    return acc;
  }, {});
  const liveViewers = (await Promise.all(active.map((e) => presence.activeViewerCount(e.id)))).reduce((a, b) => a + b, 0);
  const heartbeat = await getNumberSetting('heartbeat_seconds', 5);
  res.json({
    heartbeatSeconds: heartbeat,
    streaming: streamingStatus(),
    serverTime: Date.now(),
    events: { total, counts, live: active.map((e) => eventService.eventView(e, requestOrigin(req))) },
    activeViewers: liveViewers,
    revenue,
    gateway: paymentService.gatewayInfo(),
    auth: await authService.getAuthStatus(),
    settings,
    recentAudit: audit.entries,
  });
}));

/* Events -------------------------------------------------------------------- */

const eventCreateSchema = z.object({
  title: z.string(),
  description: z.string().optional(),
  scheduledStartAt: z.union([z.number().int().nonnegative(), z.null()]).optional(),
  priceRupees: z.number().nonnegative(),
  currency: z.string().optional(),
  streamProvider: z.enum(['auto', 'relay', 'mux', 'cloudflare']).optional(),
  allowPip: z.boolean().optional(),
  allowQualitySelect: z.boolean().optional(),
  dvr: z.boolean().optional(),
  maxQuality: z.string().max(20).optional(),
});

router.get('/events', asyncHandler(async (req, res) => {
  const { limit, offset } = pagination(req.query as Record<string, unknown>, 100);
  const includeArchived = String(req.query.includeArchived ?? '') === '1' || String(req.query.includeArchived ?? '') === 'true';
  const { events, total } = await eventRepo.listEvents({ includeArchived, limit, offset });
  const views = await Promise.all(
    events.map(async (event) => {
      const view = eventService.eventView(event, requestOrigin(req));
      view.stats = {
        activeViewers: await presence.activeViewerCount(event.id),
        paidViewers: (await paymentRepo.revenueStats(event.id)).paidViewers,
        revenueMinor: (await paymentRepo.revenueStats(event.id)).revenueMinor,
      };
      return view;
    }),
  );
  res.json({ events: views, total });
}));

router.post('/events', asyncHandler(async (req, res) => {
  const body = parseBody(eventCreateSchema, req.body);
  const created = await eventService.createEvent(body, actorOf(req));
  res.status(201).json(created);
}));

router.get('/events/:id', asyncHandler(async (req, res) => {
  const event = await eventRepo.getEventById(String(req.params.id));
  if (!event) throw notFound('Event not found');
  const view = eventService.eventView(event, requestOrigin(req));
  view.stats = {
    activeViewers: await presence.activeViewerCount(event.id),
    paidViewers: (await paymentRepo.revenueStats(event.id)).paidViewers,
    revenueMinor: (await paymentRepo.revenueStats(event.id)).revenueMinor,
  };
  res.json(view);
}));

router.patch('/events/:id', asyncHandler(async (req, res) => {
  const body = parseBody(eventCreateSchema.partial().extend({ enabled: z.boolean().optional() }), req.body);
  const updated = await eventService.updateEvent(String(req.params.id), body, actorOf(req));
  res.json(updated);
}));

router.post('/events/:id/enabled', asyncHandler(async (req, res) => {
  const body = parseBody(z.object({ enabled: z.boolean() }), req.body);
  res.json(await eventService.setEventEnabled(String(req.params.id), body.enabled, actorOf(req)));
}));

router.post('/events/:id/transition', asyncHandler(async (req, res) => {
  const body = parseBody(z.object({ action: z.enum(['start', 'pause', 'resume', 'end', 'rotate']) }), req.body);
  res.json(await eventService.transitionEvent(String(req.params.id), body.action, actorOf(req)));
}));

router.post('/events/:id/archive', asyncHandler(async (req, res) => {
  res.json(await eventService.archiveEvent(String(req.params.id), actorOf(req)));
}));

router.delete('/events/:id', asyncHandler(async (req, res) => {
  await eventService.deleteEvent(String(req.params.id), actorOf(req));
  res.json({ ok: true });
}));

/* Studio & program ---------------------------------------------------------- */

router.get('/events/:id/studio', asyncHandler(async (req, res) => {
  res.json(await eventService.getStudio(String(req.params.id), requestOrigin(req)));
}));

router.post('/events/:id/program', asyncHandler(async (req, res) => {
  const body = parseBody(
    z.object({
      mode: z.enum(['idle', 'screen', 'media']),
      mediaId: z.string().min(4).max(80).nullable().optional(),
      mediaPositionMs: z.number().int().nonnegative().optional(),
      mediaPaused: z.boolean().optional(),
      mediaLoop: z.boolean().optional(),
    }),
    req.body,
  );
  res.json(await eventService.setProgram(String(req.params.id), body, actorOf(req)));
}));

/** Built-in relay ingest: appends framed WebM chunks from the studio. */
router.post(
  '/broadcast/:eventId/chunk',
  express.raw({ type: () => true, limit: '8mb' }),
  asyncHandler(async (req, res) => {
    const event = await eventRepo.getEventById(String(req.params.eventId));
    if (!event) throw notFound('Event not found');
    if (event.status !== 'live') throw badRequest('Broadcast is not live');
    const chunk = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (chunk.length === 0) throw badRequest('Empty stream chunk');
    if (chunk.length > 8 * 1024 * 1024) throw badRequest('Stream chunk too large');
    const program = await eventRepo.getProgramState(event.id);
    if (!program?.epoch) throw badRequest('No active broadcast epoch');
    const file = eventService.relayFilePath(event.id, program.epoch);
    const mime = typeof req.query.mime === 'string' && req.query.mime ? req.query.mime.slice(0, 100) : null;
    await syncRelaySidecar(file, mime);
    await fs.promises.appendFile(file, chunk);
    res.json({ ok: true, bytes: chunk.length, epoch: program.epoch });
  }),
);

/* Media library -------------------------------------------------------------- */

router.get('/media', asyncHandler(async (req, res) => {
  const { limit, offset } = pagination(req.query as Record<string, unknown>, 60);
  const { assets, total } = await mediaRepo.listMediaAssets({ limit, offset });
  res.json({ assets: assets.map(eventService.mediaView), total });
}));

router.post('/media', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) throw badRequest('Attach a media file');
  const durationMs = req.query.durationMs ? Number.parseInt(String(req.query.durationMs), 10) : null;
  const width = req.query.width ? Number.parseInt(String(req.query.width), 10) : null;
  const height = req.query.height ? Number.parseInt(String(req.query.height), 10) : null;
  const asset = await eventService.saveMediaUpload(
    {
      buffer: req.file.buffer,
      originalname: req.file.originalname || 'upload',
      mimetype: req.file.mimetype || 'application/octet-stream',
      size: req.file.size,
    },
    {
      durationMs: Number.isFinite(durationMs) ? durationMs : null,
      width: Number.isFinite(width) ? width : null,
      height: Number.isFinite(height) ? height : null,
    },
    actorOf(req),
  );
  res.status(201).json(asset);
}));

router.delete('/media/:id', asyncHandler(async (req, res) => {
  await eventService.deleteMediaAsset(String(req.params.id), actorOf(req));
  res.json({ ok: true });
}));

router.get('/media/:id/file', asyncHandler(async (req, res) => {
  const asset = await mediaRepo.getMediaAsset(String(req.params.id));
  if (!asset) throw notFound('Media not found');
  const filePath = eventService.mediaFilePath(asset);
  if (!fs.existsSync(filePath)) throw notFound('Media file is missing');
  res.setHeader('Content-Type', asset.mime);
  res.setHeader('Cache-Control', 'private, max-age=0');
  res.sendFile(filePath);
}));

/* Analytics ------------------------------------------------------------------ */

router.get('/events/:id/analytics', asyncHandler(async (req, res) => {
  const eventId = String(req.params.id);
  const event = await eventRepo.getEventById(eventId);
  if (!event) throw notFound('Event not found');
  const { limit, offset } = pagination(req.query as Record<string, unknown>, 50);
  const [audience, payments, revenue, access, recent, transactions] = await Promise.all([
    presence.eventAudienceSummary(eventId),
    presence.eventPaymentSummary(eventId),
    paymentRepo.revenueStats(eventId),
    paymentRepo.listAccess(eventId, { limit, offset }),
    viewerRepo.listRecentViewers(eventId, 50),
    paymentRepo.listTransactions({ eventId, limit: 25, offset: 0 }),
  ]);
  res.json({
    event: eventService.eventView(event, requestOrigin(req)),
    audience,
    payments,
    revenue,
    access,
    recentViewers: recent,
    recentTransactions: transactions.transactions,
  });
}));

router.get('/analytics/overview', asyncHandler(async (req, res) => {
  const { events } = await eventRepo.listEvents({ limit: 200 });
  const rows = await Promise.all(
    events.map(async (event) => {
      const [audience, revenue] = await Promise.all([
        presence.eventAudienceSummary(event.id),
        paymentRepo.revenueStats(event.id),
      ]);
      return {
        eventId: event.id,
        title: event.title,
        status: event.status,
        scheduledStartAt: event.scheduledStartAt,
        startedAt: event.startedAt,
        activeViewers: audience.activeViewers,
        totalViewersSeen: audience.totalViewersSeen,
        totalWatchSeconds: audience.totalWatchSeconds,
        avgWatchSeconds: audience.avgWatchSeconds,
        revenueMinor: revenue.revenueMinor,
        paidViewers: revenue.paidViewers,
      };
    }),
  );
  res.json({ events: rows, totals: await paymentRepo.revenueStats() });
}));

/* Payments ------------------------------------------------------------------- */

router.get('/payments', asyncHandler(async (req, res) => {
  const { limit, offset } = pagination(req.query as Record<string, unknown>, 50);
  const eventId = typeof req.query.eventId === 'string' && req.query.eventId ? req.query.eventId : undefined;
  const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
  const [transactions, revenue] = await Promise.all([
    paymentRepo.listTransactions({ eventId, status, limit, offset }),
    paymentRepo.revenueStats(eventId),
  ]);
  res.json({ ...transactions, stats: revenue });
}));

router.post('/payments/:id/refund', asyncHandler(async (req, res) => {
  const actor = actorOf(req);
  await paymentService.refundTransaction({ transactionId: String(req.params.id), actor: actor.actor, ip: actor.ip });
  res.json({ ok: true });
}));

/* Viewers & access ----------------------------------------------------------- */

router.get('/viewers', asyncHandler(async (req, res) => {
  const eventId = typeof req.query.eventId === 'string' ? req.query.eventId : '';
  if (!eventId) throw badRequest('eventId query parameter is required');
  const event = await eventRepo.getEventById(eventId);
  if (!event) throw notFound('Event not found');
  const { limit, offset } = pagination(req.query as Record<string, unknown>, 50);
  const [access, activeCount, recent] = await Promise.all([
    paymentRepo.listAccess(eventId, { limit, offset }),
    presence.activeViewerCount(eventId),
    viewerRepo.listRecentViewers(eventId, 100),
  ]);
  res.json({ event: eventService.eventView(event, requestOrigin(req)), ...access, activeViewers: activeCount, recentViewers: recent });
}));

router.post('/viewers/grant', asyncHandler(async (req, res) => {
  const body = parseBody(z.object({ eventId: z.string().min(4), viewerId: z.string().min(4) }), req.body);
  const actor = actorOf(req);
  await paymentService.grantViewerAccess({ eventId: body.eventId, viewerId: body.viewerId, actor: actor.actor, ip: actor.ip });
  res.status(201).json({ ok: true });
}));

router.post('/viewers/revoke', asyncHandler(async (req, res) => {
  const body = parseBody(
    z.object({ eventId: z.string().min(4), viewerId: z.string().min(4), reason: z.string().max(200).optional() }),
    req.body,
  );
  const actor = actorOf(req);
  const changed = await paymentService.revokeViewerAccess({
    eventId: body.eventId,
    viewerId: body.viewerId,
    actor: actor.actor,
    reason: body.reason || 'revoked_by_owner',
    ip: actor.ip,
  });
  res.json({ ok: true, changed });
}));

/* Security ------------------------------------------------------------------- */

router.get('/security/overview', asyncHandler(async (req, res) => {
  const [sessions, auth, audit] = await Promise.all([
    authService.listActiveSessions(req.admin!.id),
    authService.getAuthStatus(),
    auditRepo.listAudit({ limit: 100 }),
  ]);
  res.json({
    admin: { id: req.admin!.id, email: req.admin!.email, totpEnabled: req.admin!.totpEnabled, lastLoginAt: req.admin!.lastLoginAt, lastLoginIp: req.admin!.lastLoginIp },
    currentSessionId: req.adminSession!.id,
    sessions,
    auth,
    audit: audit.entries,
    env: {
      cookieSecure: env.cookieSecure,
      sessionIdleMinutes: env.adminSessionIdleMinutes,
      sessionAbsoluteHours: env.adminSessionAbsoluteHours,
      gateway: paymentService.gatewayInfo(),
    },
  });
}));

router.get('/audit', asyncHandler(async (req, res) => {
  const { limit, offset } = pagination(req.query as Record<string, unknown>, 60);
  res.json(await auditRepo.listAudit({ limit, offset }));
}));

/* Settings ------------------------------------------------------------------- */

const SETTING_LIMITS: Record<string, (value: string) => string> = {
  heartbeat_seconds: (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 2 || n > 60) throw badRequest('heartbeat_seconds must be between 2 and 60');
    return String(Math.round(n));
  },
  presence_window_seconds: (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 10 || n > 300) throw badRequest('presence_window_seconds must be between 10 and 300');
    return String(Math.round(n));
  },
  allow_new_checkouts: (v) => (v === 'true' || v === '1' ? 'true' : 'false'),
  emergency_shutdown: (v) => (v === 'true' || v === '1' ? 'true' : 'false'),
};

router.get('/settings', asyncHandler(async (_req, res) => {
  const [shutdown] = await Promise.all([getBooleanSetting('emergency_shutdown')]);
  void shutdown;
  res.json({
    settings: await getAllSettings(),
    defaults: SETTING_DEFAULTS,
    gateway: paymentService.gatewayInfo(),
    environment: {
      nodeEnv: env.nodeEnv,
      publicBaseUrl: env.publicBaseUrl,
      maxUploadMb: env.maxUploadMb,
      paymentProvider: env.paymentProvider,
      streamProvider: env.streamProvider,
      razorpayConfigured: env.razorpay.configured,
      muxConfigured: env.mux.configured,
      cloudflareConfigured: env.cloudflare.configured,
      redisConfigured: Boolean(env.redisUrl),
      postgresConfigured: Boolean(env.databaseUrl),
    },
  });
}));

router.put('/settings', asyncHandler(async (req, res) => {
  const raw = (req.body ?? {}) as Record<string, unknown>;
  const updated: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in SETTING_DEFAULTS) || key === 'max_events_per_page') continue;
    let str = String(value ?? '').trim();
    if (SETTING_LIMITS[key]) str = SETTING_LIMITS[key](str);
    if (key === 'emergency_message' || key === 'platform_name' || key === 'support_email') {
      str = str.slice(0, 300);
    }
    await setSetting(key, str);
    updated.push(key);
  }
  if (Object.keys(raw).includes('emergency_shutdown')) {
    await auditRepo.writeAudit({
      actor: req.admin!.email,
      action: String(raw.emergency_shutdown) === 'true' || String(raw.emergency_shutdown) === '1' ? 'emergency_shutdown_enabled' : 'emergency_shutdown_disabled',
      targetType: 'system_settings',
      targetId: 'emergency_shutdown',
      ip: clientIp(req),
      userAgent: userAgentOf(req),
    });
  }
  res.json({ ok: true, updated, settings: await getAllSettings() });
}));

export default router;
