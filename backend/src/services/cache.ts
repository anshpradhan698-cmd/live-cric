/**
 * Cache / presence layer.
 *
 * Uses Redis when REDIS_URL is configured (required for multi-instance
 * deployments so rate limits and live presence are shared), otherwise an
 * in-process implementation for single-instance development.
 */
import type Redis from 'ioredis';
import { env } from '../config/env';

export interface CacheDriver {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<void>;
  incr(key: string, ttlSeconds: number): Promise<number>;
  /** Presence: mark a viewer as recently active. */
  presenceTouch(eventId: string, viewerKey: string): Promise<void>;
  presenceDrop(eventId: string, viewerKey: string): Promise<void>;
  /** Distinct viewers active within the trailing window. */
  presenceCount(eventId: string, windowMs: number): Promise<number>;
  presenceKeys(eventId: string, windowMs: number): Promise<string[]>;
  clearEvent(eventId: string): Promise<void>;
}

const PRESENCE_PREFIX = 'presence:event:';

class MemoryCache implements CacheDriver {
  private values = new Map<string, { value: string; expiresAt: number }>();
  private counters = new Map<string, { count: number; expiresAt: number }>();
  private presence = new Map<string, Map<string, number>>();

  private sweep(): void {
    const now = Date.now();
    for (const [key, entry] of this.values) if (entry.expiresAt <= now) this.values.delete(key);
    for (const [key, entry] of this.counters) if (entry.expiresAt <= now) this.counters.delete(key);
  }

  async get(key: string): Promise<string | null> {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.values.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds = 300): Promise<void> {
    this.values.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    if (this.values.size > 5000) this.sweep();
  }

  async del(key: string): Promise<void> {
    this.values.delete(key);
    this.counters.delete(key);
  }

  async incr(key: string, ttlSeconds: number): Promise<number> {
    const now = Date.now();
    const existing = this.counters.get(key);
    if (!existing || existing.expiresAt <= now) {
      this.counters.set(key, { count: 1, expiresAt: now + ttlSeconds * 1000 });
      return 1;
    }
    existing.count += 1;
    return existing.count;
  }

  async presenceTouch(eventId: string, viewerKey: string): Promise<void> {
    let bucket = this.presence.get(eventId);
    if (!bucket) {
      bucket = new Map();
      this.presence.set(eventId, bucket);
    }
    bucket.set(viewerKey, Date.now());
  }

  async presenceDrop(eventId: string, viewerKey: string): Promise<void> {
    this.presence.get(eventId)?.delete(viewerKey);
  }

  async presenceKeys(eventId: string, windowMs: number): Promise<string[]> {
    const bucket = this.presence.get(eventId);
    if (!bucket) return [];
    const cutoff = Date.now() - windowMs;
    const active: string[] = [];
    for (const [key, seen] of bucket) {
      if (seen >= cutoff) active.push(key);
      else bucket.delete(key);
    }
    return active;
  }

  async presenceCount(eventId: string, windowMs: number): Promise<number> {
    return (await this.presenceKeys(eventId, windowMs)).length;
  }

  async clearEvent(eventId: string): Promise<void> {
    this.presence.delete(eventId);
  }
}

class RedisCache implements CacheDriver {
  constructor(private client: Redis) {}

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlSeconds = 300): Promise<void> {
    await this.client.set(key, value, 'EX', Math.max(1, ttlSeconds));
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  async incr(key: string, ttlSeconds: number): Promise<number> {
    const count = await this.client.incr(key);
    if (count === 1) await this.client.expire(key, Math.max(1, ttlSeconds));
    return count;
  }

  async presenceTouch(eventId: string, viewerKey: string): Promise<void> {
    const key = PRESENCE_PREFIX + eventId;
    await this.client.zadd(key, Date.now(), viewerKey);
    await this.client.expire(key, 300);
  }

  async presenceDrop(eventId: string, viewerKey: string): Promise<void> {
    await this.client.zrem(PRESENCE_PREFIX + eventId, viewerKey);
  }

  async presenceCount(eventId: string, windowMs: number): Promise<number> {
    const key = PRESENCE_PREFIX + eventId;
    await this.client.zremrangebyscore(key, 0, Date.now() - windowMs);
    return this.client.zcard(key);
  }

  async presenceKeys(eventId: string, windowMs: number): Promise<string[]> {
    const key = PRESENCE_PREFIX + eventId;
    await this.client.zremrangebyscore(key, 0, Date.now() - windowMs);
    return this.client.zrange(key, 0, -1);
  }

  async clearEvent(eventId: string): Promise<void> {
    await this.client.del(PRESENCE_PREFIX + eventId);
  }
}

let driver: CacheDriver | null = null;
let redisClient: Redis | null = null;

export function cache(): CacheDriver {
  if (driver) return driver;
  if (env.redisUrl) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const RedisCtor = require('ioredis');
    redisClient = new RedisCtor(env.redisUrl, { maxRetriesPerRequest: 3, lazyConnect: false });
    redisClient?.on?.('error', (err: Error) => console.error('[redis] error:', err.message));
    driver = new RedisCache(redisClient as Redis);
  } else {
    driver = new MemoryCache();
  }
  return driver;
}

export function cacheBackendName(): 'redis' | 'memory' {
  return env.redisUrl ? 'redis' : 'memory';
}

export async function closeCache(): Promise<void> {
  if (redisClient) {
    await redisClient.quit().catch(() => undefined);
    redisClient = null;
  }
  driver = null;
}
