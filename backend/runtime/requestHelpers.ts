import type { Context } from 'hono';

export async function readJsonBody<T extends Record<string, unknown> = Record<string, unknown>>(
  c: Context
): Promise<Partial<T>> {
  try {
    const contentLength = c.req.header('content-length');
    if (contentLength === '0') {
      return {};
    }
    const text = await c.req.text();
    if (!text.trim()) {
      return {};
    }
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Partial<T>) : {};
  } catch {
    return {};
  }
}

export function getClientIp(c: Context): string {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    ''
  );
}
