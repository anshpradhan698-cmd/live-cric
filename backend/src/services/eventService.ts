/**
 * Events, broadcast lifecycle, program composition (screen vs. media),
 * media library and the public viewer payload.
 */
import fs from 'node:fs';
import path from 'node:path';
import { env, baseUrl } from '../config/env';
import { randomSlug, randomToken, signPayload } from '../security/crypto';
import * as eventRepo from '../models/eventRepo';
import * as mediaRepo from '../models/mediaRepo';
import * as paymentRepo from '../models/paymentRepo';
import { writeAudit } from '../models/auditRepo';
import { getBooleanSetting, getNumberSetting, getSetting } from '../models/settingsRepo';
import { adapterByName, resolveStreamProvider, streamingStatus, relayTokenFor, type PlaybackAuth } from '../streaming/providers';
import * as presence from './presenceService';
import { gatewayStatus } from '../payments/gateways';
import { db, newId, now, asNumber, parseJson } from '../database/client';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../middleware/errors';

export interface ActorContext {
  actor: string;
  ip: string;
  userAgent?: string;
  origin?: string;
}

export interface MediaView extends mediaRepo.MediaAsset {
  fileUrl: string;
}

export interface EventView extends eventRepo.BroadcastEvent {
  urls: { live: string; checkout: string };
  stats?: { activeViewers: number; paidViewers: number; revenueMinor: number };
}

/* Helpers ------------------------------------------------------------------- */

function rupeesToMinor(rupees: number): number {
  if (!Number.isFinite(rupees) || rupees < 0) throw badRequest('Price must be a positive number');
  const minor = Math.round(rupees * 100);
  if (minor > 0 && minor < 100) throw badRequest('Minimum price is ₹1 (or set the event to free)');
  if (minor > 100_000_000) throw badRequest('Price is too large');
  return minor;
}

async function uniqueSlug(): Promise<string> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const slug = randomSlug(12);
    if (!(await eventRepo.slugExists(slug))) return slug;
  }
  throw new ApiError(500, 'Could not generate a unique event link', 'slug_exhausted');
}

function cleanTitle(value: string): string {
  const title = value.trim();
  if (title.length < 2 || title.length > 140) throw badRequest('Title must be between 2 and 140 characters');
  return title;
}

function cleanDescription(value: string | undefined): string {
  const description = (value ?? '').trim();
  if (description.length > 4000) throw badRequest('Description is too long (max 4000 characters)');
  return description;
}

export function eventView(event: eventRepo.BroadcastEvent, origin?: string): EventView {
  const base = baseUrl(origin);
  return {
    ...event,
    urls: { live: `${base}/live/${event.slug}`, checkout: `${base}/pay/${event.checkoutToken}` },
  };
}

export function mediaView(asset: mediaRepo.MediaAsset): MediaView {
  return { ...asset, fileUrl: `/api/admin/media/${asset.id}/file` };
}

export function mediaFilePath(asset: mediaRepo.MediaAsset): string {
  const safe = path.basename(asset.storageKey);
  return path.join(env.uploadsDir, safe);
}

/* Event CRUD ---------------------------------------------------------------- */

export async function createEvent(
  input: {
    title: string;
    description?: string;
    scheduledStartAt?: number | null;
    priceRupees: number;
    currency?: string;
    streamProvider?: string;
    allowPip?: boolean;
    allowQualitySelect?: boolean;
    dvr?: boolean;
    maxQuality?: string;
  },
  ctx: ActorContext,
): Promise<EventView> {
  const title = cleanTitle(input.title);
  const description = cleanDescription(input.description);
  const priceAmount = rupeesToMinor(input.priceRupees);
  const currency = (input.currency || 'INR').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw badRequest('Currency must be a 3-letter code');
  const scheduledStartAt = input.scheduledStartAt ?? null;
  if (scheduledStartAt !== null && (!Number.isFinite(scheduledStartAt) || scheduledStartAt < 0)) {
    throw badRequest('Invalid schedule date');
  }
  const provider = resolveStreamProvider(input.streamProvider);
  const slug = await uniqueSlug();
  const checkoutToken = randomToken(16);
  const status: eventRepo.EventStatus = scheduledStartAt && scheduledStartAt > Date.now() ? 'scheduled' : 'draft';

  const event = await eventRepo.createEvent({
    slug,
    checkoutToken,
    title,
    description,
    scheduledStartAt,
    priceAmount,
    currency,
    status,
    streamProvider: provider.name,
  });
  await eventRepo.upsertEventSettings(event.id, {
    allowPip: input.allowPip ?? true,
    allowQualitySelect: input.allowQualitySelect ?? true,
    dvr: input.dvr ?? false,
    maxQuality: input.maxQuality ?? 'auto',
  });
  await writeAudit({
    actor: ctx.actor,
    action: 'event_created',
    targetType: 'event',
    targetId: event.id,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
    meta: { slug, priceAmount, currency, status, streamProvider: provider.name },
  });
  return eventView(event, ctx.origin);
}

export async function updateEvent(
  id: string,
  input: {
    title?: string;
    description?: string;
    scheduledStartAt?: number | null;
    priceRupees?: number;
    currency?: string;
    enabled?: boolean;
    streamProvider?: string;
    allowPip?: boolean;
    allowQualitySelect?: boolean;
    dvr?: boolean;
    maxQuality?: string;
  },
  ctx: ActorContext,
): Promise<EventView> {
  const event = await eventRepo.getEventById(id);
  if (!event) throw notFound('Event not found');
  if (event.status === 'archived') throw conflict('Archived events cannot be edited');
  if (event.status === 'ended') throw conflict('Ended events cannot be edited');

  const patch: Record<string, unknown> = {};
  if (input.title !== undefined) patch.title = cleanTitle(input.title);
  if (input.description !== undefined) patch.description = cleanDescription(input.description);
  if (input.priceRupees !== undefined) {
    if (event.status === 'live' || event.status === 'paused') throw conflict('Price cannot be changed while live');
    patch.priceAmount = rupeesToMinor(input.priceRupees);
  }
  if (input.currency !== undefined) {
    const currency = input.currency.toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw badRequest('Currency must be a 3-letter code');
    patch.currency = currency;
  }
  if (input.enabled !== undefined) patch.enabled = input.enabled;
  if (input.streamProvider !== undefined && input.streamProvider !== event.streamProvider) {
    if (event.streamIngestUrl) throw conflict('Stream provider cannot change after the stream was provisioned');
    const provider = resolveStreamProvider(input.streamProvider);
    patch.streamProvider = provider.name;
  }
  if (input.scheduledStartAt !== undefined) {
    const scheduledStartAt = input.scheduledStartAt;
    if (scheduledStartAt !== null && (!Number.isFinite(scheduledStartAt) || scheduledStartAt < 0)) {
      throw badRequest('Invalid schedule date');
    }
    patch.scheduledStartAt = scheduledStartAt;
    if (event.status === 'draft' && scheduledStartAt && scheduledStartAt > Date.now()) patch.status = 'scheduled';
    if (event.status === 'scheduled' && (!scheduledStartAt || scheduledStartAt <= Date.now())) patch.status = 'draft';
  }
  if (Object.keys(patch).length > 0) await eventRepo.updateEvent(id, patch);

  if (
    input.allowPip !== undefined ||
    input.allowQualitySelect !== undefined ||
    input.dvr !== undefined ||
    input.maxQuality !== undefined
  ) {
    await eventRepo.upsertEventSettings(id, {
      ...(input.allowPip !== undefined ? { allowPip: input.allowPip } : {}),
      ...(input.allowQualitySelect !== undefined ? { allowQualitySelect: input.allowQualitySelect } : {}),
      ...(input.dvr !== undefined ? { dvr: input.dvr } : {}),
      ...(input.maxQuality !== undefined ? { maxQuality: input.maxQuality } : {}),
    });
  }

  const updated = await eventRepo.getEventById(id);
  await writeAudit({
    actor: ctx.actor,
    action: 'event_updated',
    targetType: 'event',
    targetId: id,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
    meta: { fields: Object.keys(patch) },
  });
  return eventView(updated!, ctx.origin);
}

export async function setEventEnabled(id: string, enabled: boolean, ctx: ActorContext): Promise<EventView> {
  const event = await eventRepo.getEventById(id);
  if (!event) throw notFound('Event not found');
  if (event.status === 'archived') throw conflict('Archived events cannot be changed');
  await eventRepo.updateEvent(id, { enabled });
  await writeAudit({
    actor: ctx.actor,
    action: enabled ? 'event_enabled' : 'event_disabled',
    targetType: 'event',
    targetId: id,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });
  return eventView((await eventRepo.getEventById(id))!, ctx.origin);
}

export async function archiveEvent(id: string, ctx: ActorContext): Promise<EventView> {
  const event = await eventRepo.getEventById(id);
  if (!event) throw notFound('Event not found');
  if (event.status === 'live' || event.status === 'paused') {
    throw conflict('Stop the broadcast before archiving this event');
  }
  if (event.status !== 'archived') {
    await eventRepo.updateEvent(id, { status: 'archived', archivedAt: Date.now(), enabled: false });
    await presence.clearEventPresence(id);
  }
  await writeAudit({
    actor: ctx.actor,
    action: 'event_archived',
    targetType: 'event',
    targetId: id,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
  });
  return eventView((await eventRepo.getEventById(id))!, ctx.origin);
}

export async function deleteEvent(id: string, ctx: ActorContext): Promise<void> {
  const event = await eventRepo.getEventById(id);
  if (!event) throw notFound('Event not found');
  if (event.status === 'live' || event.status === 'paused') {
    throw conflict('Stop the broadcast before deleting this event');
  }
  const tx = await paymentRepo.listTransactions({ eventId: id, limit: 1 });
  if (tx.total > 0) throw conflict('This event has payment records. Archive it instead of deleting.');
  await eventRepo.deleteEvent(id);
  await presence.clearEventPresence(id);
  await writeAudit({
    actor: ctx.actor,
    action: 'event_deleted',
    targetType: 'event',
    targetId: id,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
    meta: { slug: event.slug, title: event.title },
  });
}

/* Broadcast lifecycle ------------------------------------------------------- */

async function recordSession(event: eventRepo.BroadcastEvent, epoch: string, status: string): Promise<void> {
  await db.query(
    `INSERT INTO broadcast_sessions (id, event_id, provider, mode, status, epoch, started_at, meta, created_at)
     VALUES (?, ?, ?, 'screen', ?, ?, ?, ?, ?)`,
    [newId(), event.id, event.streamProvider, status, epoch, Date.now(), '{}', Date.now()],
  );
}

async function updateSessionStatus(eventId: string, epoch: string | null, status: string): Promise<void> {
  if (!epoch) return;
  const endedAt = status === 'ended' ? Date.now() : null;
  await db.query(
    `UPDATE broadcast_sessions SET status = ?, ended_at = COALESCE(?, ended_at) WHERE event_id = ? AND epoch = ?`,
    [status, endedAt, eventId, epoch],
  );
}

export type TransitionAction = 'start' | 'pause' | 'resume' | 'end' | 'rotate';

export async function transitionEvent(id: string, action: TransitionAction, ctx: ActorContext): Promise<EventView> {
  const event = await eventRepo.getEventById(id);
  if (!event) throw notFound('Event not found');
  const program = await eventRepo.getProgramState(id);
  const timestamp = Date.now();

  if (action === 'start') {
    if (event.status === 'archived') throw conflict('Archived events cannot be started');
    if (event.status === 'ended') throw conflict('Ended events cannot be restarted — create a new event');
    if (event.status === 'live') return eventView(event, ctx.origin);
    if (await getBooleanSetting('emergency_shutdown')) {
      throw conflict('Emergency shutdown is active. Disable it in Settings → Security before going live.');
    }

    let ingestUrl = event.streamIngestUrl;
    let streamKey = event.streamKey;
    let playbackId = event.playbackId;
    let playbackUrl = event.playbackUrl;
    if (!ingestUrl) {
      const adapter = resolveStreamProvider(event.streamProvider);
      const provision = await adapter.provision({ id: event.id, slug: event.slug });
      ingestUrl = provision.ingestUrl;
      streamKey = provision.streamKey;
      playbackId = provision.playbackId;
      playbackUrl = provision.playbackUrl;
      await eventRepo.updateEvent(id, {
        streamProvider: provision.provider,
        streamIngestUrl: ingestUrl,
        streamKey,
        playbackId,
        playbackUrl,
      });
    }

    const epoch = randomToken(8);
    await eventRepo.updateEvent(id, {
      status: 'live',
      startedAt: event.startedAt ?? timestamp,
      endedAt: null,
      enabled: true,
    });
    await eventRepo.upsertProgramState(id, {
      mode: event.streamProvider === 'relay' ? 'screen' : 'screen',
      mediaId: null,
      mediaStartedAt: null,
      mediaPositionMs: 0,
      mediaPaused: false,
      epoch,
    });
    await recordSession(event, epoch, 'live');
    await writeAudit({
      actor: ctx.actor,
      action: 'broadcast_started',
      targetType: 'event',
      targetId: id,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      meta: { epoch, provider: event.streamProvider },
    });
  } else if (action === 'pause') {
    if (event.status !== 'live') throw conflict('Only a live event can be paused');
    await eventRepo.updateEvent(id, { status: 'paused' });
    await updateSessionStatus(id, program?.epoch ?? null, 'paused');
    await writeAudit({ actor: ctx.actor, action: 'broadcast_paused', targetType: 'event', targetId: id, ip: ctx.ip, userAgent: ctx.userAgent });
  } else if (action === 'resume') {
    if (event.status !== 'paused') throw conflict('Only a paused event can be resumed');
    await eventRepo.updateEvent(id, { status: 'live' });
    // Freeze-aware media timeline: the paused period must not advance the program clock.
    const pausedSince = event.updatedAt ?? timestamp;
    const shift = Math.max(0, timestamp - pausedSince);
    if (program && program.mode === 'media' && program.mediaStartedAt != null && !program.mediaPaused) {
      await eventRepo.upsertProgramState(id, { mediaStartedAt: program.mediaStartedAt + shift });
    }
    // The built-in relay is a per-epoch file: resume starts a fresh epoch so
    // the studio publishes a new WebM header and viewers get a clean player.
    const relayEpoch = event.streamProvider === 'relay' ? randomToken(8) : null;
    if (relayEpoch) {
      await eventRepo.upsertProgramState(id, { epoch: relayEpoch });
      await updateSessionStatus(id, program?.epoch ?? null, 'ended');
      await recordSession(event, relayEpoch, 'live');
    } else {
      await updateSessionStatus(id, program?.epoch ?? null, 'live');
    }
    await writeAudit({ actor: ctx.actor, action: 'broadcast_resumed', targetType: 'event', targetId: id, ip: ctx.ip, userAgent: ctx.userAgent });
  } else if (action === 'end') {
    if (event.status !== 'live' && event.status !== 'paused') throw conflict('Only a live or paused event can be ended');
    await eventRepo.updateEvent(id, { status: 'ended', endedAt: timestamp });
    await eventRepo.upsertProgramState(id, { mode: 'idle', mediaId: null, mediaStartedAt: null, mediaPositionMs: 0, mediaPaused: false });
    await updateSessionStatus(id, program?.epoch ?? null, 'ended');
    await presence.clearEventPresence(id);
    try {
      await adapterByName(event.streamProvider).release({
        id: event.id,
        streamProvider: event.streamProvider,
        playbackId: event.playbackId,
        streamKey: event.streamKey,
      });
    } catch (error) {
      console.error('[stream] release failed:', error instanceof Error ? error.message : error);
    }
    if (event.streamProvider !== 'relay') {
      await eventRepo.updateEvent(id, { streamIngestUrl: null, streamKey: null });
    }
    await writeAudit({ actor: ctx.actor, action: 'broadcast_ended', targetType: 'event', targetId: id, ip: ctx.ip, userAgent: ctx.userAgent });
  } else if (action === 'rotate') {
    if (event.status !== 'live') throw conflict('Stream can only be rotated while live');
    const epoch = randomToken(8);
    await eventRepo.upsertProgramState(id, { epoch, mode: 'screen', mediaId: null, mediaStartedAt: null, mediaPositionMs: 0, mediaPaused: false });
    await updateSessionStatus(id, program?.epoch ?? null, 'ended');
    await recordSession(event, epoch, 'live');
    await writeAudit({ actor: ctx.actor, action: 'broadcast_stream_rotated', targetType: 'event', targetId: id, ip: ctx.ip, userAgent: ctx.userAgent });
  }
  return eventView((await eventRepo.getEventById(id))!, ctx.origin);
}

/* Studio -------------------------------------------------------------------- */

export interface StudioSessionRow {
  id: string;
  provider: string;
  status: string;
  epoch: string | null;
  startedAt: number | null;
  endedAt: number | null;
}

export async function listStudioSessions(eventId: string): Promise<StudioSessionRow[]> {
  const rows = await db.query(
    'SELECT * FROM broadcast_sessions WHERE event_id = ? ORDER BY created_at DESC LIMIT 5',
    [eventId],
  );
  return rows.rows.map((row: Record<string, any>) => ({
    id: String(row.id),
    provider: String(row.provider),
    status: String(row.status),
    epoch: row.epoch ? String(row.epoch) : null,
    startedAt: row.started_at == null ? null : asNumber(row.started_at),
    endedAt: row.ended_at == null ? null : asNumber(row.ended_at),
  }));
}

export async function getStudio(eventId: string, origin?: string): Promise<Record<string, unknown>> {
  const event = await eventRepo.getEventById(eventId);
  if (!event) throw notFound('Event not found');
  const [settings, program, sessions, activeViewers, gateway, streaming, heartbeatSeconds, windowSeconds] = await Promise.all([
    eventRepo.getEventSettings(eventId),
    eventRepo.getProgramState(eventId),
    listStudioSessions(eventId),
    presence.activeViewerCount(eventId),
    Promise.resolve(gatewayStatus()),
    Promise.resolve(streamingStatus()),
    getNumberSetting('heartbeat_seconds', 5),
    presence.presenceWindowSeconds(),
  ]);
  let programMedia: MediaView | null = null;
  if (program?.mode === 'media' && program.mediaId) {
    const asset = await mediaRepo.getMediaAsset(program.mediaId);
    if (asset) programMedia = mediaView(asset);
  }
  return {
    serverTime: Date.now(),
    event: eventView(event, origin),
    settings: settings ?? { eventId, allowPip: true, allowQualitySelect: true, dvr: false, maxQuality: 'auto', extra: {}, updatedAt: Date.now() },
    program: program ?? { eventId, mode: 'idle', mediaId: null, mediaStartedAt: null, mediaPositionMs: 0, mediaPaused: false, mediaLoop: false, epoch: null, updatedAt: Date.now() },
    programMedia,
    sessions,
    activeViewers,
    heartbeatSeconds,
    presenceWindowSeconds: windowSeconds,
    gateway,
    streaming,
    ingest: {
      provider: event.streamProvider,
      ingestUrl: event.streamIngestUrl,
      streamKey: event.streamProvider === 'relay' ? null : event.streamKey,
      playbackId: event.playbackId,
      relayChunkUrl: `/api/admin/broadcast/${event.id}/chunk`,
    },
  };
}

/* Program composition -------------------------------------------------------- */

export async function setProgram(
  eventId: string,
  patch: {
    mode: 'idle' | 'screen' | 'media';
    mediaId?: string | null;
    mediaPositionMs?: number;
    mediaPaused?: boolean;
    mediaLoop?: boolean;
  },
  ctx: ActorContext,
): Promise<{ program: eventRepo.ProgramState; programMedia: MediaView | null }> {
  const event = await eventRepo.getEventById(eventId);
  if (!event) throw notFound('Event not found');
  if (event.status !== 'live' && event.status !== 'paused') throw conflict('Program changes require the event to be live');
  const current = (await eventRepo.getProgramState(eventId)) ?? {
    eventId,
    mode: 'idle' as const,
    mediaId: null,
    mediaStartedAt: null,
    mediaPositionMs: 0,
    mediaPaused: false,
    mediaLoop: false,
    epoch: null,
    updatedAt: Date.now(),
  };
  const timestamp = Date.now();
  let program: eventRepo.ProgramState;

  if (patch.mode === 'idle') {
    program = await eventRepo.upsertProgramState(eventId, {
      mode: 'idle',
      mediaId: null,
      mediaStartedAt: null,
      mediaPositionMs: 0,
      mediaPaused: false,
    });
  } else if (patch.mode === 'screen') {
    // Built-in relay: returning to screen starts a new epoch so the publisher
    // begins a fresh WebM header and viewers re-attach with a clean buffer.
    const needsNewEpoch = event.streamProvider === 'relay' && (current.mode !== 'screen' || !current.epoch);
    const epoch = needsNewEpoch ? randomToken(8) : undefined;
    program = await eventRepo.upsertProgramState(eventId, {
      mode: 'screen',
      mediaId: null,
      mediaStartedAt: null,
      mediaPositionMs: 0,
      mediaPaused: false,
      ...(epoch ? { epoch } : {}),
    });
    if (epoch) {
      await updateSessionStatus(eventId, current.epoch, 'ended');
      await recordSession(event, epoch, 'live');
    }
  } else {
    const mediaId = patch.mediaId ?? current.mediaId;
    if (!mediaId) throw badRequest('Choose a media asset to put on air');
    const asset = await mediaRepo.getMediaAsset(mediaId);
    if (!asset) throw notFound('Media asset not found');
    if (asset.kind === 'image') {
      program = await eventRepo.upsertProgramState(eventId, {
        mode: 'media',
        mediaId: asset.id,
        mediaStartedAt: timestamp,
        mediaPositionMs: 0,
        mediaPaused: false,
        mediaLoop: patch.mediaLoop ?? current.mediaLoop,
      });
    } else {
      const sameMedia = current.mode === 'media' && current.mediaId === asset.id;
      let positionMs = patch.mediaPositionMs;
      if (positionMs === undefined) positionMs = sameMedia ? current.mediaPositionMs : 0;
      positionMs = Math.max(0, Math.floor(positionMs));
      const paused = patch.mediaPaused ?? (sameMedia ? current.mediaPaused : false);
      // Pausing an already-advancing video: freeze the computed position.
      if (sameMedia && paused && !patch.mediaPositionMs && !current.mediaPaused && current.mediaStartedAt) {
        positionMs = Math.max(0, timestamp - current.mediaStartedAt);
      }
      const restart = !sameMedia || (patch.mediaPositionMs !== undefined && patch.mediaPositionMs === 0 && paused === false);
      const startedAt = paused ? null : restart ? timestamp - positionMs : timestamp - positionMs;
      program = await eventRepo.upsertProgramState(eventId, {
        mode: 'media',
        mediaId: asset.id,
        mediaStartedAt: startedAt,
        mediaPositionMs: positionMs,
        mediaPaused: paused,
        mediaLoop: patch.mediaLoop ?? (sameMedia ? current.mediaLoop : false),
      });
    }
  }

  await writeAudit({
    actor: ctx.actor,
    action: 'program_changed',
    targetType: 'event',
    targetId: eventId,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
    meta: { mode: program.mode, mediaId: program.mediaId, paused: program.mediaPaused, positionMs: program.mediaPositionMs },
  });
  let programMedia: MediaView | null = null;
  if (program.mode === 'media' && program.mediaId) {
    const asset = await mediaRepo.getMediaAsset(program.mediaId);
    if (asset) programMedia = mediaView(asset);
  }
  return { program, programMedia };
}

/* Media library -------------------------------------------------------------- */

export const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
export const VIDEO_MIMES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);

export function classifyMedia(mime: string, originalName: string): { kind: mediaRepo.MediaKind; ext: string } {
  const lowerName = originalName.toLowerCase();
  const extFromName = path.extname(lowerName).replace('.', '');
  if (IMAGE_MIMES.has(mime)) {
    const ext = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1];
    return { kind: 'image', ext };
  }
  if (VIDEO_MIMES.has(mime)) {
    const ext = mime === 'video/mp4' ? 'mp4' : mime === 'video/webm' ? 'webm' : 'mov';
    return { kind: 'video', ext };
  }
  if (['mp4', 'webm', 'mov', 'm4v'].includes(extFromName)) {
    const ext = extFromName === 'm4v' ? 'mp4' : extFromName;
    return { kind: 'video', ext };
  }
  throw badRequest('Unsupported file type. Allowed: JPG, JPEG, PNG, WEBP images and MP4/WEBM/MOV videos.');
}

export async function saveMediaUpload(
  file: { buffer: Buffer; originalname: string; mimetype: string; size: number },
  input: { durationMs?: number | null; width?: number | null; height?: number | null; eventId?: string | null },
  ctx: ActorContext,
): Promise<MediaView> {
  if (!file || !file.buffer || file.buffer.length === 0) throw badRequest('No file received');
  if (file.size > env.maxUploadMb * 1024 * 1024) throw badRequest(`File exceeds the ${env.maxUploadMb} MB upload limit`);
  const { kind, ext } = classifyMedia(file.mimetype, file.originalname || 'upload');
  const storageKey = `${kind}-${randomToken(10)}.${ext}`;
  const target = path.join(env.uploadsDir, storageKey);
  await fs.promises.writeFile(target, file.buffer);
  const asset = await mediaRepo.createMediaAsset({
    eventId: input.eventId ?? null,
    kind,
    storageKey,
    originalName: (file.originalname || 'upload').slice(0, 200),
    mime: file.mimetype || (kind === 'image' ? 'image/jpeg' : 'video/mp4'),
    sizeBytes: file.size,
    durationMs: input.durationMs ?? null,
    width: input.width ?? null,
    height: input.height ?? null,
  });
  await writeAudit({
    actor: ctx.actor,
    action: 'media_uploaded',
    targetType: 'media_asset',
    targetId: asset.id,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
    meta: { kind, sizeBytes: file.size, originalName: asset.originalName },
  });
  return mediaView(asset);
}

export async function deleteMediaAsset(id: string, ctx: ActorContext): Promise<void> {
  const asset = await mediaRepo.getMediaAsset(id);
  if (!asset) throw notFound('Media asset not found');
  const liveUse = await db.query(
    `SELECT event_id FROM program_state WHERE media_id = ? AND mode = 'media' LIMIT 1`,
    [id],
  );
  if (liveUse.rows.length > 0) {
    const liveEventId = String(liveUse.rows[0].event_id);
    const liveEvent = await eventRepo.getEventById(liveEventId);
    if (liveEvent && (liveEvent.status === 'live' || liveEvent.status === 'paused')) {
      throw conflict('This media is currently on air. Switch the program away from it before deleting.');
    }
    await eventRepo.upsertProgramState(liveEventId, { mode: 'idle', mediaId: null, mediaStartedAt: null, mediaPositionMs: 0, mediaPaused: false });
  }
  await mediaRepo.deleteMediaAsset(id);
  await fs.promises.unlink(mediaFilePath(asset)).catch(() => undefined);
  await writeAudit({
    actor: ctx.actor,
    action: 'media_deleted',
    targetType: 'media_asset',
    targetId: id,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
    meta: { originalName: asset.originalName },
  });
}

/* Public payload ------------------------------------------------------------- */

export function publicMediaToken(mediaId: string, viewerId: string, ttlSeconds = 300): string {
  return signPayload({ k: 'media', m: mediaId, v: viewerId }, ttlSeconds);
}

export function relayFilePath(eventId: string, epoch: string): string {
  return path.join(env.streamDir, `${eventId}-${epoch}.webm`);
}

export interface PublicProgramView {
  mode: 'idle' | 'screen' | 'media';
  mediaId: string | null;
  mediaKind: mediaRepo.MediaKind | null;
  mediaUrl: string | null;
  mediaStartedAt: number | null;
  mediaPositionMs: number;
  mediaPaused: boolean;
  mediaLoop: boolean;
  durationMs: number | null;
  epoch: string | null;
}

export async function publicEventPayload(slug: string, viewerId: string | null, origin?: string): Promise<Record<string, unknown>> {
  const event = await eventRepo.getEventBySlug(slug);
  if (!event) throw notFound('Event not found');
  const [shutdown, shutdownMessage] = await Promise.all([
    getBooleanSetting('emergency_shutdown'),
    getSetting('emergency_message'),
  ]);
  if (shutdown) {
    return { status: 'unavailable', message: shutdownMessage || 'Broadcast temporarily unavailable.', title: event.title };
  }
  if (event.status === 'archived' || event.status === 'draft' || !event.enabled) {
    return { status: 'unavailable', message: 'This event is not available.', title: null };
  }

  const nowMs = Date.now();
  const access = viewerId ? await paymentRepo.getAccess(event.id, viewerId) : null;
  const hasAccess = Boolean(access && !access.revokedAt);
  const [program, settings, heartbeatSeconds, windowSeconds, viewerCount] = await Promise.all([
    eventRepo.getProgramState(event.id),
    eventRepo.getEventSettings(event.id),
    getNumberSetting('heartbeat_seconds', 5),
    presence.presenceWindowSeconds(),
    presence.activeViewerCount(event.id),
  ]);

  const isLive = event.status === 'live';
  const isPaused = event.status === 'paused';
  const isActive = isLive || isPaused;

  let playback: (PlaybackAuth & { provider: string }) | null = null;
  if (hasAccess && isActive && viewerId) {
    try {
      const auth = await adapterByName(event.streamProvider).authorizePlayback(
        { id: event.id, slug: event.slug, streamProvider: event.streamProvider, playbackId: event.playbackId },
        viewerId,
        90,
      );
      if (auth) {
        playback = { ...auth, provider: event.streamProvider };
        if (auth.kind === 'relay') {
          playback.url = `${auth.url}${auth.url.includes('?') ? '&' : '?'}epoch=${encodeURIComponent(program?.epoch ?? '')}`;
        }
      }
    } catch (error) {
      console.error('[stream] authorizePlayback failed:', error instanceof Error ? error.message : error);
    }
  }

  const programView: PublicProgramView = {
    mode: program?.mode ?? 'idle',
    mediaId: program?.mediaId ?? null,
    mediaKind: null,
    mediaUrl: null,
    mediaStartedAt: program?.mediaStartedAt ?? null,
    mediaPositionMs: program?.mediaPositionMs ?? 0,
    mediaPaused: program?.mediaPaused ?? false,
    mediaLoop: program?.mediaLoop ?? false,
    durationMs: null,
    epoch: program?.epoch ?? null,
  };
  if (hasAccess && isActive && program?.mode === 'media' && program.mediaId && viewerId) {
    const asset = await mediaRepo.getMediaAsset(program.mediaId);
    if (asset) {
      programView.mediaKind = asset.kind;
      programView.durationMs = asset.durationMs;
      programView.mediaUrl = `/api/public/media/${asset.id}?token=${encodeURIComponent(publicMediaToken(asset.id, viewerId))}`;
    }
  }

  return {
    status: event.status,
    serverTime: nowMs,
    title: event.title,
    description: event.description,
    slug: event.slug,
    scheduledStartAt: event.scheduledStartAt,
    priceAmount: event.priceAmount,
    currency: event.currency,
    enabled: event.enabled,
    startedAt: event.startedAt,
    endedAt: event.endedAt,
    hasAccess,
    accessSource: access?.source ?? null,
    viewerId,
    viewerCount,
    heartbeatSeconds,
    presenceWindowSeconds: windowSeconds,
    allowPip: settings?.allowPip ?? true,
    allowQualitySelect: settings?.allowQualitySelect ?? true,
    program: programView,
    playback,
    checkoutUrl: `/pay/${event.checkoutToken}`,
  };
}

export { relayTokenFor };
