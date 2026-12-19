import { db, newId, now, asNumber, parseJson } from '../database/client';

export type EventStatus = 'draft' | 'scheduled' | 'live' | 'paused' | 'ended' | 'archived';

export interface BroadcastEvent {
  id: string;
  slug: string;
  title: string;
  description: string;
  scheduledStartAt: number | null;
  priceAmount: number;
  currency: string;
  status: EventStatus;
  enabled: boolean;
  checkoutToken: string;
  streamProvider: string;
  streamIngestUrl: string | null;
  streamKey: string | null;
  playbackId: string | null;
  playbackUrl: string | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  endedAt: number | null;
  archivedAt: number | null;
}

export interface EventSettings {
  eventId: string;
  allowPip: boolean;
  allowQualitySelect: boolean;
  dvr: boolean;
  maxQuality: string;
  extra: Record<string, unknown>;
  updatedAt: number;
}

export interface ProgramState {
  eventId: string;
  mode: 'idle' | 'screen' | 'media';
  mediaId: string | null;
  mediaStartedAt: number | null;
  mediaPositionMs: number;
  mediaPaused: boolean;
  mediaLoop: boolean;
  epoch: string | null;
  updatedAt: number;
}

function mapEvent(row: Record<string, any>): BroadcastEvent {
  return {
    id: String(row.id),
    slug: String(row.slug),
    title: String(row.title),
    description: String(row.description ?? ''),
    scheduledStartAt: row.scheduled_start_at == null ? null : asNumber(row.scheduled_start_at),
    priceAmount: asNumber(row.price_amount),
    currency: String(row.currency ?? 'INR'),
    status: String(row.status) as EventStatus,
    enabled: asNumber(row.enabled) === 1,
    checkoutToken: String(row.checkout_token),
    streamProvider: String(row.stream_provider ?? 'relay'),
    streamIngestUrl: row.stream_ingest_url ? String(row.stream_ingest_url) : null,
    streamKey: row.stream_key ? String(row.stream_key) : null,
    playbackId: row.playback_id ? String(row.playback_id) : null,
    playbackUrl: row.playback_url ? String(row.playback_url) : null,
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
    startedAt: row.started_at == null ? null : asNumber(row.started_at),
    endedAt: row.ended_at == null ? null : asNumber(row.ended_at),
    archivedAt: row.archived_at == null ? null : asNumber(row.archived_at),
  };
}

export async function createEvent(params: {
  slug: string;
  checkoutToken: string;
  title: string;
  description: string;
  scheduledStartAt: number | null;
  priceAmount: number;
  currency: string;
  status: EventStatus;
  streamProvider: string;
}): Promise<BroadcastEvent> {
  const id = newId();
  const timestamp = now();
  await db.query(
    `INSERT INTO events (id, slug, title, description, scheduled_start_at, price_amount, currency, status, enabled,
        checkout_token, stream_provider, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    [
      id,
      params.slug,
      params.title,
      params.description,
      params.scheduledStartAt,
      params.priceAmount,
      params.currency,
      params.status,
      params.checkoutToken,
      params.streamProvider,
      timestamp,
      timestamp,
    ],
  );
  await upsertEventSettings(id, {});
  await upsertProgramState(id, {});
  const created = await getEventById(id);
  if (!created) throw new Error('Event creation failed');
  return created;
}

const EVENT_PATCH_COLUMNS: Record<string, string> = {
  title: 'title',
  description: 'description',
  scheduledStartAt: 'scheduled_start_at',
  priceAmount: 'price_amount',
  currency: 'currency',
  status: 'status',
  enabled: 'enabled',
  streamProvider: 'stream_provider',
  streamIngestUrl: 'stream_ingest_url',
  streamKey: 'stream_key',
  playbackId: 'playback_id',
  playbackUrl: 'playback_url',
  startedAt: 'started_at',
  endedAt: 'ended_at',
  archivedAt: 'archived_at',
};

export async function updateEvent(id: string, patch: Record<string, unknown>): Promise<void> {
  const fields: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [key, value] of Object.entries(patch)) {
    const column = EVENT_PATCH_COLUMNS[key];
    if (!column) continue;
    fields.push(`${column} = ?`);
    if (typeof value === 'boolean') values.push(value ? 1 : 0);
    else if (value === undefined) values.push(null);
    else values.push(value as string | number | null);
  }
  fields.push('updated_at = ?');
  values.push(now());
  values.push(id);
  await db.query(`UPDATE events SET ${fields.join(', ')} WHERE id = ?`, values);
}

export async function getEventById(id: string): Promise<BroadcastEvent | null> {
  const result = await db.query('SELECT * FROM events WHERE id = ? LIMIT 1', [id]);
  return result.rows[0] ? mapEvent(result.rows[0]) : null;
}

export async function getEventBySlug(slug: string): Promise<BroadcastEvent | null> {
  const result = await db.query('SELECT * FROM events WHERE slug = ? LIMIT 1', [slug]);
  return result.rows[0] ? mapEvent(result.rows[0]) : null;
}

export async function getEventByCheckoutToken(token: string): Promise<BroadcastEvent | null> {
  const result = await db.query('SELECT * FROM events WHERE checkout_token = ? LIMIT 1', [token]);
  return result.rows[0] ? mapEvent(result.rows[0]) : null;
}

export async function getEventByCheckoutToken(token: string): Promise<BroadcastEvent | null> {
  const result = await db.query('SELECT * FROM events WHERE checkout_token = ? LIMIT 1', [token]);
  return result.rows[0] ? mapEvent(result.rows[0]) : null;
}

export async function listEvents(params: { includeArchived?: boolean; limit?: number; offset?: number } = {}): Promise<{
  events: BroadcastEvent[];
  total: number;
}> {
  const limit = Math.min(params.limit ?? 100, 200);
  const offset = params.offset ?? 0;
  const where = params.includeArchived ? '' : "WHERE status <> 'archived' AND archived_at IS NULL";
  const rows = await db.query(`SELECT * FROM events ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`, [limit, offset]);
  const totalRow = await db.query<{ total: number }>(`SELECT COUNT(*) AS total FROM events ${where}`);
  return { events: rows.rows.map(mapEvent), total: asNumber(totalRow.rows[0]?.total) };
}

export async function slugExists(slug: string): Promise<boolean> {
  const result = await db.query('SELECT 1 AS ok FROM events WHERE slug = ? LIMIT 1', [slug]);
  return result.rows.length > 0;
}

export async function deleteEvent(id: string): Promise<void> {
  await db.query('DELETE FROM events WHERE id = ?', [id]);
}

/* Settings ------------------------------------------------------------------ */

export async function upsertEventSettings(eventId: string, patch: Record<string, unknown>): Promise<void> {
  const existing = await getEventSettings(eventId);
  const merged = {
    allowPip: patch.allowPip ?? existing?.allowPip ?? true,
    allowQualitySelect: patch.allowQualitySelect ?? existing?.allowQualitySelect ?? true,
    dvr: patch.dvr ?? existing?.dvr ?? false,
    maxQuality: (patch.maxQuality as string) ?? existing?.maxQuality ?? 'auto',
    extra: (patch.extra as Record<string, unknown>) ?? existing?.extra ?? {},
  };
  await db.query('DELETE FROM event_settings WHERE event_id = ?', [eventId]);
  await db.query(
    `INSERT INTO event_settings (event_id, allow_pip, allow_quality_select, dvr, max_quality, extra, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      eventId,
      merged.allowPip ? 1 : 0,
      merged.allowQualitySelect ? 1 : 0,
      merged.dvr ? 1 : 0,
      merged.maxQuality,
      JSON.stringify(merged.extra),
      now(),
    ],
  );
}

export async function getEventSettings(eventId: string): Promise<EventSettings | null> {
  const result = await db.query('SELECT * FROM event_settings WHERE event_id = ? LIMIT 1', [eventId]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    eventId: String(row.event_id),
    allowPip: asNumber(row.allow_pip) === 1,
    allowQualitySelect: asNumber(row.allow_quality_select) === 1,
    dvr: asNumber(row.dvr) === 1,
    maxQuality: String(row.max_quality ?? 'auto'),
    extra: parseJson<Record<string, unknown>>(row.extra, {}),
    updatedAt: asNumber(row.updated_at),
  };
}

/* Program state -------------------------------------------------------------- */

export async function upsertProgramState(eventId: string, patch: Partial<ProgramState>): Promise<ProgramState> {
  const existing = (await getProgramState(eventId)) ?? {
    eventId,
    mode: 'idle' as const,
    mediaId: null,
    mediaStartedAt: null,
    mediaPositionMs: 0,
    mediaPaused: false,
    mediaLoop: false,
    epoch: null,
    updatedAt: now(),
  };
  const next: ProgramState = {
    eventId,
    mode: (patch.mode ?? existing.mode) as ProgramState['mode'],
    mediaId: patch.mediaId !== undefined ? patch.mediaId : existing.mediaId,
    mediaStartedAt: patch.mediaStartedAt !== undefined ? patch.mediaStartedAt : existing.mediaStartedAt,
    mediaPositionMs: patch.mediaPositionMs !== undefined ? patch.mediaPositionMs : existing.mediaPositionMs,
    mediaPaused: patch.mediaPaused !== undefined ? patch.mediaPaused : existing.mediaPaused,
    mediaLoop: patch.mediaLoop !== undefined ? patch.mediaLoop : existing.mediaLoop,
    epoch: patch.epoch !== undefined ? patch.epoch : existing.epoch,
    updatedAt: now(),
  };
  await db.query('DELETE FROM program_state WHERE event_id = ?', [eventId]);
  await db.query(
    `INSERT INTO program_state (event_id, mode, media_id, media_started_at, media_position_ms, media_paused, media_loop, epoch, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      next.eventId,
      next.mode,
      next.mediaId,
      next.mediaStartedAt,
      next.mediaPositionMs,
      next.mediaPaused ? 1 : 0,
      next.mediaLoop ? 1 : 0,
      next.epoch,
      next.updatedAt,
    ],
  );
  return next;
}

export async function getProgramState(eventId: string): Promise<ProgramState | null> {
  const result = await db.query('SELECT * FROM program_state WHERE event_id = ? LIMIT 1', [eventId]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    eventId: String(row.event_id),
    mode: String(row.mode) as ProgramState['mode'],
    mediaId: row.media_id ? String(row.media_id) : null,
    mediaStartedAt: row.media_started_at == null ? null : asNumber(row.media_started_at),
    mediaPositionMs: asNumber(row.media_position_ms),
    mediaPaused: asNumber(row.media_paused) === 1,
    mediaLoop: asNumber(row.media_loop) === 1,
    epoch: row.epoch ? String(row.epoch) : null,
    updatedAt: asNumber(row.updated_at),
  };
}
