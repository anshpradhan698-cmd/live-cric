import type { NextFunction, Request, Response } from 'express';
import { cache } from '../services/cache';
import { ApiError } from './errors';

export interface RateLimitOptions {
  key: (req: Request) => string;
  limit: number;
  windowSeconds: number;
  message?: string;
}

/** Fixed-window rate limiter backed by Redis (multi-instance) or memory. */
export function rateLimit(options: RateLimitOptions) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const bucket = await cache().incr(`ratelimit:${options.key(req)}`, options.windowSeconds);
      res.setHeader('X-RateLimit-Limit', String(options.limit));
      if (bucket > options.limit) {
        res.setHeader('Retry-After', String(options.windowSeconds));
        throw new ApiError(429, options.message ?? 'Too many requests, please slow down', 'rate_limited');
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function ipKey(prefix: string) {
  return (req: Request): string => `${prefix}:${req.admin?.id ?? 'anon'}:${req.clientIp ?? req.ip ?? 'unknown'}`;
}
