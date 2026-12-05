import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { dbFirst, dbRun } from '../database/db.ts';
import type { AuthFailureCode, AuthenticatedUser } from '../runtime/types.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { waitUntilSafe } from '../runtime/context.ts';
import { constantTimeEqualHex, hashToken } from '../security/auth.ts';

export type { AuthFailureCode, AuthenticatedUser };

export function isHttpsRequest(c: Context): boolean {
  try {
    const url = new URL(c.req.url);
    if (url.protocol === 'https:') return true;
  } catch {
    // ignore URL parse error
  }
  const fwdProto = String(c.req.header('x-forwarded-proto') || '').toLowerCase();
  if (fwdProto.split(',').some((p) => p.trim() === 'https')) return true;
  const origin = String(c.req.header('origin') || '').toLowerCase();
  if (origin.startsWith('https://')) return true;
  const referer = String(c.req.header('referer') || '').toLowerCase();
  if (referer.startsWith('https://')) return true;
  return false;
}

export function setSessionCookie(c: Context, rawToken: string, maxAgeMs: number): void {
  const isHttps = isHttpsRequest(c);
  const parts = [
    `moonpro_session=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
  ];
  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  c.header('Set-Cookie', parts.join('; '), { append: true });
}

export function clearSessionCookie(c: Context): void {
  const isHttps = isHttpsRequest(c);
  const parts = ['moonpro_session=', 'Path=/', 'HttpOnly', 'Max-Age=0'];
  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  c.header('Set-Cookie', parts.join('; '), { append: true });
}

function verifyCsrfForCookieMutation(c: Context): boolean {
  const method = c.req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (c.req.header('x-requested-with') === 'MoonPro') return true;
  const origin = c.req.header('origin');
  const rawHost = String(c.req.header('x-forwarded-host') || c.req.header('host') || '');
  const primaryHost = rawHost.split(',')[0].trim();
  if (origin && primaryHost) {
    try {
      const parsed = new URL(origin);
      return parsed.host === primaryHost || parsed.hostname === primaryHost.split(':')[0];
    } catch {
      return false;
    }
  }
  return false;
}

async function resolveSessionRowByHash(
  column: 'token_hash' | 'bearer_hash',
  tokenHash: string
): Promise<{ user?: AuthenticatedUser; failure?: { code: AuthFailureCode; message: string } }> {
  const row = await dbFirst<Record<string, unknown>>(
    `SELECT s.id as session_id, s.expires_at, u.id, u.email, u.username, u.display_name, u.role, u.is_active
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.${column} = ?`,
    [tokenHash]
  );

  if (!row) {
    return {
      failure: {
        code: 'INVALID_SESSION',
        message: 'Session is invalid or has been signed out. Please sign in again.',
      },
    };
  }

  if (new Date(String(row.expires_at)).getTime() <= Date.now()) {
    await dbRun('DELETE FROM sessions WHERE id = ?', [row.session_id]);
    return {
      failure: {
        code: 'SESSION_EXPIRED',
        message: 'Your session has expired. Please sign in again.',
      },
    };
  }

  if (Number(row.is_active) !== 1) {
    return {
      failure: {
        code: 'ACCOUNT_DISABLED',
        message: 'Account is disabled by administrator.',
      },
    };
  }

  return {
    user: {
      id: String(row.id),
      email: String(row.email),
      username: String(row.username),
      displayName: String(row.display_name),
      role: row.role as 'user' | 'admin',
      authMethod: 'session',
      sessionId: String(row.session_id),
    },
  };
}

export async function attachAuthIfPresent(c: Context<HonoAppEnv>): Promise<AuthenticatedUser | null> {
  c.set('authFailure', undefined);

  // 1. Check Bearer header (API key or in-memory session bearer token)
  const authHeader = c.req.header('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) {
      if (token.startsWith('mp_live_')) {
        const keyHash = await hashToken(token);
        const row = await dbFirst<Record<string, unknown>>(
          `SELECT k.id as key_id, k.key_hash, k.scopes, k.status, k.revoked_at, k.deleted_at, u.id, u.email, u.username, u.display_name, u.role, u.is_active
           FROM api_keys k
           JOIN users u ON u.id = k.user_id
           WHERE k.key_hash = ?`,
          [keyHash]
        );

        const hashMatch = Boolean(row) && constantTimeEqualHex(String(row?.key_hash || ''), keyHash);
        const isKeyActive =
          Boolean(row) &&
          hashMatch &&
          String(row?.status || 'active') === 'active' &&
          !row?.revoked_at &&
          !row?.deleted_at &&
          Number(row?.is_active) === 1;

        if (isKeyActive && row) {
          waitUntilSafe(
            dbRun("UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?", [row.key_id])
          );
          const user: AuthenticatedUser = {
            id: String(row.id),
            email: String(row.email),
            username: String(row.username),
            displayName: String(row.display_name),
            role: row.role as 'user' | 'admin',
            authMethod: 'api_key',
            apiKeyId: String(row.key_id),
            apiScopes: String(row.scopes || '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          };
          c.set('authUser', user);
          return user;
        }
        c.set('authFailure', {
          code: 'INVALID_SESSION',
          message: 'API key is invalid, revoked, or deleted.',
        });
        return null;
      }

      const tokenHash = await hashToken(token);
      const byBearer = await resolveSessionRowByHash('bearer_hash', tokenHash);
      if (byBearer.user) {
        c.set('authUser', byBearer.user);
        return byBearer.user;
      }
      const byPrimary = await resolveSessionRowByHash('token_hash', tokenHash);
      if (byPrimary.user) {
        c.set('authUser', byPrimary.user);
        return byPrimary.user;
      }
      c.set(
        'authFailure',
        byBearer.failure?.code === 'SESSION_EXPIRED' ? byBearer.failure : byPrimary.failure
      );
    }
  }

  // 2. Check HttpOnly cookie (falls back cleanly if Bearer header absent or superseded)
  const rawCookie = getCookie(c, 'moonpro_session') || '';
  if (rawCookie) {
    const cookieHash = await hashToken(rawCookie);
    const cookieResult = await resolveSessionRowByHash('token_hash', cookieHash);
    if (cookieResult.user) {
      if (!verifyCsrfForCookieMutation(c)) {
        c.set('authFailure', {
          code: 'CSRF_VALIDATION_FAILED',
          message: 'Request origin check failed. Please refresh and try again.',
        });
        return null;
      }
      c.set('authUser', cookieResult.user);
      c.set('authFailure', undefined);
      return cookieResult.user;
    }
    c.set('authFailure', cookieResult.failure);
  }

  if (!c.get('authFailure')) {
    c.set('authFailure', {
      code: 'AUTHENTICATION_REQUIRED',
      message: 'Authentication required. Please sign in to MoonPro.',
    });
  }
  return null;
}

export const requireAuth = createMiddleware<HonoAppEnv>(async (c, next) => {
  const user = await attachAuthIfPresent(c);
  if (!user) {
    const failure = c.get('authFailure') || {
      code: 'AUTHENTICATION_REQUIRED' as AuthFailureCode,
      message: 'Authentication required. Please sign in to MoonPro.',
    };
    const status =
      failure.code === 'ACCOUNT_DISABLED' || failure.code === 'CSRF_VALIDATION_FAILED' ? 403 : 401;
    return c.json(
      {
        error: failure.message,
        code: failure.code,
      },
      status
    );
  }
  await next();
});

export const requireAdmin = createMiddleware<HonoAppEnv>(async (c, next) => {
  const user = await attachAuthIfPresent(c);
  if (!user) {
    const failure = c.get('authFailure') || {
      code: 'AUTHENTICATION_REQUIRED' as AuthFailureCode,
      message: 'Authentication required.',
    };
    const status =
      failure.code === 'ACCOUNT_DISABLED' || failure.code === 'CSRF_VALIDATION_FAILED' ? 403 : 401;
    return c.json({ error: failure.message, code: failure.code }, status);
  }
  if (user.role !== 'admin') {
    return c.json({ error: 'Administrator privileges required.', code: 'PERMISSION_DENIED' }, 403);
  }
  await next();
});
