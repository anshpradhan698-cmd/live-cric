/**
 * Live audience presence.
 *
 * Viewers send a heartbeat every few seconds; each heartbeat refreshes a
 * per-event presence entry in Redis (or memory) with a TTL equal to the
 * presence window. The eye counter is the number of distinct unexpired
 * entries -- payment transactions are never counted as active viewers.
 */
import { cache } from './cache';
import { getNumberSetting } from '../models/settingsRepo';
import { upsertViewerAnalytics, eventAnalytics, listRecentViewers } from '../models/viewerRepo';
import * as paymentRepo from '../models/paymentRepo';

export async function presenceWindowSeconds(): Promise<number> {
  return Math.max(10, await getNumberSetting('presence_window_seconds', 20));
}

export async function touchPresence(eventId: string, viewerId: string): Promise<void> {
  await cache().presenceTouch(eventId, viewerId);
}

export async function dropPresence(eventId: string, viewerId: string): Promise<void> {
  await cache().presenceDrop(eventId, viewerId);
}

export async function activeViewerCount(eventId: string): Promise<number> {
  const windowMs = (await presenceWindowSeconds()) * 1000;
  return cache().presenceCount(eventId, windowMs);
}

export async function recordHeartbeat(params: {
  eventId: string;
  viewerId: string;
  ip: string | null;
  userAgent: string | null;
  joinedAt?: number | null;
  watchDeltaSeconds?: number;
}): Promise<number> {
  const timestamp = Date.now();
  await cache().presenceTouch(params.eventId, params.viewerId);
  const delta = Math.min(Math.max(params.watchDeltaSeconds ?? 0, 0), 120);
  await upsertViewerAnalytics({
    eventId: params.eventId,
    viewerId: params.viewerId,
    joinedAt: params.joinedAt && params.joinedAt > 0 && params.joinedAt <= timestamp ? params.joinedAt : timestamp,
    lastSeenAt: timestamp,
    watchSecondsDelta: delta,
    ip: params.ip,
    userAgent: params.userAgent,
  });
  return activeViewerCount(params.eventId);
}

export async function eventAudienceSummary(eventId: string): Promise<{
  activeViewers: number;
  totalViewersSeen: number;
  totalWatchSeconds: number;
  avgWatchSeconds: number;
  withinWindow: number;
}> {
  const [active, analytics, windowSeconds] = await Promise.all([
    activeViewerCount(eventId),
    eventAnalytics(eventId),
    presenceWindowSeconds(),
  ]);
  const recent = await listRecentViewers(eventId, 500);
  const cutoff = Date.now() - windowSeconds * 1000;
  return {
    activeViewers: active,
    totalViewersSeen: analytics.totalViewersSeen,
    totalWatchSeconds: analytics.totalWatchSeconds,
    avgWatchSeconds: analytics.avgWatchSeconds,
    withinWindow: recent.filter((viewer) => viewer.lastSeenAt >= cutoff).length,
  };
}

export async function eventPaymentSummary(eventId: string): Promise<{
  paidCount: number;
  revenue: number;
  pendingCount: number;
  failedCount: number;
  refunded: number;
  accessTotal: number;
}> {
  const [revenue, access] = await Promise.all([paymentRepo.revenueStats(eventId), paymentRepo.listAccess(eventId, { limit: 1 })]);
  return {
    paidCount: revenue.successfulPayments,
    revenue: revenue.revenueMinor,
    pendingCount: revenue.pendingPayments,
    failedCount: revenue.failedPayments,
    refunded: revenue.refundedAmountMinor,
    accessTotal: access.total,
  };
}

export async function clearEventPresence(eventId: string): Promise<void> {
  await cache().clearEvent(eventId);
}
