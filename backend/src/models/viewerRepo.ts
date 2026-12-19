import { db, newId, now, asNumber } from '../database/client';

export interface Viewer {
  id: string;
  createdAt: number;
  lastIp: string | null;
  userAgent: string | null;
}

export async function createViewer(params: {
  tokenHash: string;
  ip: string | null;
  userAgent: string | null;
}): Promise<Viewer> {
  const id = newId();
  const timestamp = now();
  await db.query('INSERT INTO viewers (id, token_hash, created_at, last_ip, user_agent) VALUES (?, ?, ?, ?, ?)', [
    id,
    params.tokenHash,
    timestamp,
    params.ip,
    params.userAgent,
  ]);
  return { id, createdAt: timestamp, lastIp: params.ip, userAgent: params.userAgent };
}

export async function getViewerByTokenHash(tokenHash: string): Promise<Viewer | null> {
  const result = await db.query('SELECT * FROM viewers WHERE token_hash = ? LIMIT 1', [tokenHash]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    createdAt: asNumber(row.created_at),
    lastIp: row.last_ip ? String(row.last_ip) : null,
    userAgent: row.user_agent ? String(row.user_agent) : null,
  };
}

export async function touchViewer(id: string, ip: string | null, userAgent: string | null): Promise<void> {
  await db.query('UPDATE viewers SET last_ip = ?, user_agent = ? WHERE id = ?', [ip, userAgent, id]);
}

/* Watch analytics -------------------------------------------------------------- */

export async function upsertViewerAnalytics(params: {
  eventId: string;
  viewerId: string;
  joinedAt: number;
  lastSeenAt: number;
  watchSecondsDelta: number;
  ip: string | null;
  userAgent: string | null;
}): Promise<void> {
  const existing = await db.query('SELECT * FROM viewer_analytics WHERE event_id = ? AND viewer_id = ? LIMIT 1', [
    params.eventId,
    params.viewerId,
  ]);
  if (existing.rows[0]) {
    await db.query(
      'UPDATE viewer_analytics SET last_seen_at = ?, watch_seconds = watch_seconds + ?, ip = ?, user_agent = ? WHERE event_id = ? AND viewer_id = ?',
      [params.lastSeenAt, params.watchSecondsDelta, params.ip, params.userAgent, params.eventId, params.viewerId],
    );
    return;
  }
  await db.query(
    `INSERT INTO viewer_analytics (id, event_id, viewer_id, joined_at, last_seen_at, watch_seconds, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId(),
      params.eventId,
      params.viewerId,
      params.joinedAt,
      params.lastSeenAt,
      params.watchSecondsDelta,
      params.ip,
      params.userAgent,
    ],
  );
}

export interface EventAnalytics {
  totalViewersSeen: number;
  totalWatchSeconds: number;
  avgWatchSeconds: number;
}

export async function eventAnalytics(eventId: string): Promise<EventAnalytics> {
  const result = await db.query(
    `SELECT COUNT(*) AS viewers, SUM(watch_seconds) AS seconds FROM viewer_analytics WHERE event_id = ?`,
    [eventId],
  );
  const row = result.rows[0] ?? {};
  const viewers = asNumber(row.viewers);
  const seconds = asNumber(row.seconds);
  return {
    totalViewersSeen: viewers,
    totalWatchSeconds: seconds,
    avgWatchSeconds: viewers > 0 ? Math.round(seconds / viewers) : 0,
  };
}

export async function listRecentViewers(eventId: string, limit = 50): Promise<
  Array<{ viewerId: string; joinedAt: number; lastSeenAt: number; watchSeconds: number; ip: string | null }>
> {
  const result = await db.query(
    'SELECT * FROM viewer_analytics WHERE event_id = ? ORDER BY last_seen_at DESC LIMIT ?',
    [eventId, limit],
  );
  return result.rows.map((row: Record<string, any>) => ({
    viewerId: String(row.viewer_id),
    joinedAt: asNumber(row.joined_at),
    lastSeenAt: asNumber(row.last_seen_at),
    watchSeconds: asNumber(row.watch_seconds),
    ip: row.ip ? String(row.ip) : null,
  }));
}
