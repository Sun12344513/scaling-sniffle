import { createMiddleware } from 'hono/factory';
import type { HonoAppEnv } from '../runtime/types.ts';

interface Bucket {
  count: number;
  resetAt: number;
}

export function createRateLimiter(options: { windowMs: number; max: number; name: string }) {
  const buckets = new Map<string, Bucket>();

  return createMiddleware<HonoAppEnv>(async (c, next) => {
    const now = Date.now();
    const clientIp =
      c.req.header('cf-connecting-ip') ||
      c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
      'local';
    const key = `${options.name}:${clientIp}`;
    const existing = buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      c.header('X-RateLimit-Limit', String(options.max));
      c.header('X-RateLimit-Remaining', String(options.max - 1));
      await next();
      return;
    }

    if (existing.count >= options.max) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      c.header('Retry-After', String(retryAfterSec));
      return c.json(
        {
          error: 'Rate limit exceeded. Please wait before making more requests.',
          code: 'RATE_LIMIT',
          retryAfterSeconds: retryAfterSec,
        },
        429
      );
    }

    existing.count += 1;
    c.header('X-RateLimit-Limit', String(options.max));
    c.header('X-RateLimit-Remaining', String(Math.max(0, options.max - existing.count)));
    await next();
  });
}
