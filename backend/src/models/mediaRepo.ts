import { db, newId, now, asNumber } from '../database/client';

export type MediaKind = 'image' | 'video';

export interface MediaAsset {
  id: string;
  eventId: string | null;
  kind: MediaKind;
  storageKey: string;
  originalName: string;
  mime: string;
  sizeBytes: number;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  createdAt: number;
}

function mapMedia(row: Record<string, any>): MediaAsset {
  return {
    id: String(row.id),
    eventId: row.event_id ? String(row.event_id) : null,
    kind: String(row.kind) as MediaKind,
    storageKey: String(row.storage_key),
    originalName: String(row.original_name),
    mime: String(row.mime),
    sizeBytes: asNumber(row.size_bytes),
    durationMs: row.duration_ms == null ? null : asNumber(row.duration_ms),
    width: row.width == null ? null : asNumber(row.width),
    height: row.height == null ? null : asNumber(row.height),
    createdAt: asNumber(row.created_at),
  };
}

export async function createMediaAsset(params: {
  eventId?: string | null;
  kind: MediaKind;
  storageKey: string;
  originalName: string;
  mime: string;
  sizeBytes: number;
  durationMs?: number | null;
  width?: number | null;
  height?: number | null;
}): Promise<MediaAsset> {
  const id = newId();
  await db.query(
    `INSERT INTO media_assets (id, event_id, kind, storage_key, original_name, mime, size_bytes, duration_ms, width, height, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      params.eventId ?? null,
      params.kind,
      params.storageKey,
      params.originalName,
      params.mime,
      params.sizeBytes,
      params.durationMs ?? null,
      params.width ?? null,
      params.height ?? null,
      now(),
    ],
  );
  const asset = await getMediaAsset(id);
  if (!asset) throw new Error('Media asset creation failed');
  return asset;
}

export async function getMediaAsset(id: string): Promise<MediaAsset | null> {
  const result = await db.query('SELECT * FROM media_assets WHERE id = ? LIMIT 1', [id]);
  return result.rows[0] ? mapMedia(result.rows[0]) : null;
}

export async function listMediaAssets(params: { limit?: number; offset?: number } = {}): Promise<{
  assets: MediaAsset[];
  total: number;
}> {
  const limit = Math.min(params.limit ?? 60, 200);
  const offset = params.offset ?? 0;
  const rows = await db.query('SELECT * FROM media_assets ORDER BY created_at DESC LIMIT ? OFFSET ?', [limit, offset]);
  const totalRow = await db.query<{ total: number }>('SELECT COUNT(*) AS total FROM media_assets');
  return { assets: rows.rows.map(mapMedia), total: asNumber(totalRow.rows[0]?.total) };
}

export async function deleteMediaAsset(id: string): Promise<MediaAsset | null> {
  const asset = await getMediaAsset(id);
  if (!asset) return null;
  await db.query('DELETE FROM media_assets WHERE id = ?', [id]);
  return asset;
}

export async function mediaUsageBytes(): Promise<number> {
  const result = await db.query<{ total: number }>('SELECT SUM(size_bytes) AS total FROM media_assets');
  return asNumber(result.rows[0]?.total);
}
