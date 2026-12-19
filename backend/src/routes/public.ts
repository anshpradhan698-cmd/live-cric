/** Public viewer + payment endpoints. No administrative functionality here. */
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { Router } from 'express';
import { z } from 'zod';
import { clientIp, userAgentOf } from '../middleware/auth';
import { ensureViewer, readViewer, requestOrigin } from '../middleware/viewer';
import { rateLimit } from '../middleware/rateLimit';
import { ApiError, asyncHandler, badRequest, forbidden, notFound } from '../middleware/errors';
import { verifyPayload } from '../security/crypto';
import { verifyRelayToken } from '../streaming/providers';
import { resolveRelayLiveEdge } from '../services/relayService';
import * as eventService from '../services/eventService';
import * as paymentService from '../services/paymentService';
import * as presence from '../services/presenceService';
import * as eventRepo from '../models/eventRepo';
import * as mediaRepo from '../models/mediaRepo';
import * as paymentRepo from '../models/paymentRepo';
import { db } from '../database/client';

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    throw badRequest('Invalid request data', result.error.issues.map((issue) => issue.path.join('.') + ': ' + issue.message));
  }
  return result.data;
}

const router = Router();

const publicLimiter = rateLimit({
  key: (req) => `public:${clientIp(req)}`,
  limit: 240,
  windowSeconds: 60,
  message: 'Too many requests, please slow down.',
});

const paymentLimiter = rateLimit({
  key: (req) => `pay:${clientIp(req)}`,
  limit: 40,
  windowSeconds: 300,
  message: 'Too many payment attempts, please wait a few minutes.',
});

router.get('/events/:slug', asyncHandler(async (req, res) => {
  const viewer = await ensureViewer(req, res);
  const payload = await eventService.publicEventPayload(String(req.params.slug), viewer.id, requestOrigin(req));
  res.setHeader('Cache-Control', 'no-store');
  res.json(payload);
}));

router.post('/events/:slug/heartbeat', asyncHandler(async (req, res) => {
  const viewer = await ensureViewer(req, res);
  const body = parseBody(
    z.object({
      joinedAt: z.number().int().positive().optional().nullable(),
      watchDeltaSeconds: z.number().min(0).max(120).optional(),
    }),
    req.body,
  );
  const event = await eventRepo.getEventBySlug(String(req.params.slug));
  if (!event) throw notFound('Event not found');
  if (event.status !== 'live' && event.status !== 'paused') {
    res.json({ ok: true, viewerCount: 0, active: false });
    return;
  }
  if (!event.enabled) {
    res.json({ ok: true, viewerCount: 0, active: false });
    return;
  }
  const viewerCount = await presence.recordHeartbeat({
    eventId: event.id,
    viewerId: viewer.id,
    ip: clientIp(req),
    userAgent: userAgentOf(req),
    joinedAt: body.joinedAt ?? null,
    watchDeltaSeconds: body.watchDeltaSeconds ?? 0,
  });
  res.json({ ok: true, viewerCount, active: true });
}));

router.post('/events/:slug/leave', asyncHandler(async (req, res) => {
  const viewer = await readViewer(req);
  if (viewer) {
    const event = await eventRepo.getEventBySlug(String(req.params.slug));
    if (event) await presence.dropPresence(event.id, viewer.id);
  }
  res.json({ ok: true });
}));

router.post('/checkout', paymentLimiter, asyncHandler(async (req, res) => {
  const viewer = await ensureViewer(req, res);
  const body = parseBody(z.object({ slug: z.string().min(4).max(80) }), req.body);
  const session = await paymentService.createCheckout({
    slug: body.slug,
    viewerId: viewer.id,
    ip: clientIp(req),
    userAgent: userAgentOf(req),
  });
  res.status(201).json(session);
}));

router.post('/payments/confirm', paymentLimiter, asyncHandler(async (req, res) => {
  const viewer = await ensureViewer(req, res);
  const body = parseBody(
    z.object({
      orderId: z.string().min(4).max(200),
      paymentId: z.string().min(4).max(200),
      signature: z.string().min(8).max(400),
    }),
    req.body,
  );
  const result = await paymentService.confirmCheckout({
    orderId: body.orderId,
    paymentId: body.paymentId,
    signature: body.signature,
    viewerId: viewer.id,
    ip: clientIp(req),
    userAgent: userAgentOf(req),
  });
  res.json(result);
}));

router.post('/payments/sandbox-complete', paymentLimiter, asyncHandler(async (req, res) => {
  const viewer = await ensureViewer(req, res);
  const body = parseBody(z.object({ orderId: z.string().min(4).max(200) }), req.body);
  const result = await paymentService.completeSandboxCheckout({
    orderId: body.orderId,
    viewerId: viewer.id,
    ip: clientIp(req),
  });
  res.json(result);
}));

router.get('/media/:id', asyncHandler(async (req, res) => {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  const payload = verifyPayload<{ k?: string; m?: string; v?: string }>(token);
  if (!payload || payload.k !== 'media' || payload.m !== String(req.params.id) || !payload.v) {
    throw forbidden('Invalid or expired media authorization');
  }
  const viewer = await readViewer(req);
  if (!viewer || viewer.id !== payload.v) throw forbidden('This media authorization belongs to another viewer');
  const asset = await mediaRepo.getMediaAsset(String(req.params.id));
  if (!asset) throw notFound('Media not found');
  const filePath = eventService.mediaFilePath(asset);
  if (!fs.existsSync(filePath)) throw notFound('Media file is missing');
  res.setHeader('Content-Type', asset.mime);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', 'inline');
  res.sendFile(filePath);
}));

/** Built-in development relay: framed (4-byte length prefix) WebM chunks for MSE. */
router.get('/stream/:eventId', asyncHandler(async (req, res) => {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  const payload = verifyRelayToken(token);
  if (!payload || payload.e !== String(req.params.eventId)) throw forbidden('Invalid or expired stream authorization');
  const event = await eventRepo.getEventById(String(req.params.eventId));
  if (!event || event.status !== 'live') throw notFound('Stream is not live');
  const access = await paymentRepo.getAccess(event.id, payload.v);
  if (!access || access.revokedAt) throw forbidden('Payment required to watch this stream');
  const program = await eventRepo.getProgramState(event.id);
  const epoch = typeof req.query.epoch === 'string' && req.query.epoch ? req.query.epoch : program?.epoch;
  if (!epoch || !program || program.epoch !== epoch) throw new ApiError(409, 'Stream epoch changed', 'stream_epoch');

  const file = eventService.relayFilePath(event.id, epoch);
  let mime = 'video/webm;codecs="vp8,opus"';
  try {
    const sidecar = JSON.parse(await fs.promises.readFile(file + '.json', 'utf8')) as { mime?: string };
    if (sidecar.mime) mime = sidecar.mime;
  } catch { /* sidecar not written yet */ }

  res.status(200);
  res.setHeader('Content-Type', 'application/x-relay-stream');
  res.setHeader('X-Relay-Mime', mime);
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let offset = 0;
  let headerEnd = 0;
  let closed = false;
  req.on('close', () => { closed = true; });
  let tick = 0;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const writeFrame = async (bytes: Buffer): Promise<void> => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(bytes.length, 0);
    if (!res.write(Buffer.concat([header, bytes]))) {
      await once(res, 'drain');
    }
  };

  // Live edge: viewers joining mid-broadcast get the init header followed by
  // the newest clusters (bounded backlog) instead of the whole file from 0.
  try {
    const snapshot = await fs.promises.readFile(file);
    if (snapshot.length > 0) {
      const edge = resolveRelayLiveEdge(snapshot);
      if (edge.initEnd > 0 && edge.start > 0) {
        headerEnd = edge.initEnd;
        offset = edge.start;
      }
    }
  } catch { /* stream file not created yet */ }
  if (headerEnd > 0 && offset > 0) {
    try {
      const handle = await fs.promises.open(file, 'r');
      try {
        const init = Buffer.alloc(headerEnd);
        const { bytesRead } = await handle.read(init, 0, headerEnd, 0);
        if (bytesRead > 0) await writeFrame(init.subarray(0, bytesRead));
      } finally {
        await handle.close();
      }
    } catch { offset = 0; }
  }

  while (!closed) {
    tick += 1;
    let size = 0;
    try {
      size = (await fs.promises.stat(file)).size;
    } catch { size = 0; }

    if (size > offset) {
      const handle = await fs.promises.open(file, 'r');
      try {
        while (offset < size && !closed) {
          const length = Math.min(64 * 1024, size - offset);
          const buffer = Buffer.alloc(length);
          const { bytesRead } = await handle.read(buffer, 0, length, offset);
          if (!bytesRead) break;
          offset += bytesRead;
          await writeFrame(buffer.subarray(0, bytesRead));
        }
      } finally {
        await handle.close();
      }
    } else {
      await sleep(250);
    }

    if (tick % 12 === 0) {
      const fresh = await eventRepo.getEventById(event.id);
      const freshProgram = await eventRepo.getProgramState(event.id);
      if (!fresh || (fresh.status !== 'live' && fresh.status !== 'paused') || freshProgram?.epoch !== epoch) break;
    }
  }
  res.end();
}));

/** Razorpay-style embedded checkout poll: lets the viewer page check server-side status. */
router.get('/payments/status/:orderId', asyncHandler(async (req, res) => {
  const viewer = await ensureViewer(req, res);
  const tx = await paymentRepo.getTransactionByOrderId(
    String(req.query.gateway || 'razorpay'),
    String(req.params.orderId),
  );
  if (!tx || tx.viewerId !== viewer.id) throw notFound('Order not found');
  res.json({ status: tx.status, paid: tx.status === 'paid', amountMinor: tx.amount, currency: tx.currency });
}));

export default router;

// Keep helpers referenced (used by admin analytics endpoints).
export async function countActiveViewers(eventId: string): Promise<number> {
  const result = await db.query('SELECT 1 AS ok');
  void result;
  return presence.activeViewerCount(eventId);
}
export { path };

