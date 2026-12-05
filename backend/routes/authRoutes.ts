import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { getConfig } from '../config/env.ts';
import { dbBatch, dbFirst, dbRun } from '../database/db.ts';
import {
  attachAuthIfPresent,
  clearSessionCookie,
  requireAuth,
  setSessionCookie,
} from '../middleware/authMiddleware.ts';
import { getClientIp, readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { generateToken, hashPassword, hashToken, verifyPassword } from '../security/auth.ts';
import { createRateLimiter } from '../security/rateLimit.ts';
import { writeLog } from '../services/logger.ts';

const authRoutes = new Hono<HonoAppEnv>();
const authLimiter = createRateLimiter({ windowMs: 60_000, max: 30, name: 'auth' });

async function createSessionForUser(
  userId: string,
  reqHeaderUa?: string,
  ip?: string
): Promise<{ rawCookieToken: string; rawBearerToken: string; expiresAt: string }> {
  const cfg = getConfig();
  const rawCookieToken = generateToken(32);
  const rawBearerToken = generateToken(32);
  const [tokenHash, bearerHash] = await Promise.all([
    hashToken(rawCookieToken),
    hashToken(rawBearerToken),
  ]);
  const expiresAt = new Date(Date.now() + cfg.sessionTtlMs).toISOString();

  await dbBatch([
    { sql: 'DELETE FROM sessions WHERE expires_at <= ?', params: [new Date().toISOString()] },
    {
      sql: `INSERT INTO sessions (id, user_id, token_hash, bearer_hash, user_agent, ip_address, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      params: [
        crypto.randomUUID(),
        userId,
        tokenHash,
        bearerHash,
        (reqHeaderUa || '').slice(0, 200),
        ip || '',
        expiresAt,
      ],
    },
  ]);

  return { rawCookieToken, rawBearerToken, expiresAt };
}

async function refreshSessionBearerToken(sessionId: string): Promise<string> {
  const rawBearerToken = generateToken(32);
  const bearerHash = await hashToken(rawBearerToken);
  await dbRun('UPDATE sessions SET bearer_hash = ? WHERE id = ?', [bearerHash, sessionId]);
  return rawBearerToken;
}

authRoutes.get('/status', async (c) => {
  const [countRow, user] = await Promise.all([
    dbFirst<{ c: number }>('SELECT COUNT(*) as c FROM users'),
    attachAuthIfPresent(c),
  ]);
  const userCount = Number(countRow?.c || 0);

  let sessionToken: string | undefined;
  if (user?.sessionId) {
    sessionToken = await refreshSessionBearerToken(user.sessionId);
  }

  return c.json({
    hasUsers: userCount > 0,
    requiresAdminSetup: userCount === 0,
    authenticated: Boolean(user),
    sessionToken: sessionToken || null,
    authFailureCode: user ? null : c.get('authFailure')?.code || null,
    user: user
      ? {
          id: user.id,
          email: user.email,
          username: user.username,
          displayName: user.displayName,
          role: user.role,
        }
      : null,
  });
});

authRoutes.post('/setup-admin', authLimiter, async (c) => {
  const body = await readJsonBody<{
    email?: string;
    username?: string;
    displayName?: string;
    password?: string;
  }>(c);
  const { email, username, displayName, password } = body;

  if (!email || !password || String(password).length < 8) {
    return c.json(
      {
        error: 'Valid email and a password of at least 8 characters are required.',
        code: 'VALIDATION_ERROR',
      },
      400
    );
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const cleanUsername =
    String(username || normalizedEmail.split('@')[0])
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 40) || 'admin';
  const cleanDisplay = String(displayName || cleanUsername).trim().slice(0, 60) || 'Moon Studio Admin';
  const passwordHash = await hashPassword(String(password));
  const userId = crypto.randomUUID();

  try {
    const insertRes = await dbRun(
      `INSERT INTO users (id, email, username, display_name, password_hash, role)
       SELECT ?, ?, ?, ?, ?, 'admin'
       WHERE (SELECT COUNT(*) FROM users) = 0`,
      [userId, normalizedEmail, cleanUsername, cleanDisplay, passwordHash]
    );

    if (insertRes.changes === 0) {
      return c.json(
        {
          error: 'Initial administrator account has already been configured. Please sign in.',
          code: 'ADMIN_ALREADY_CLAIMED',
        },
        409
      );
    }

    await dbBatch([
      { sql: 'INSERT INTO user_settings (user_id) VALUES (?)', params: [userId] },
      {
        sql: `INSERT INTO admin_logs (id, admin_user_id, action, target_type, target_id, details_json)
              VALUES (?, ?, 'initial_admin_setup', 'user', ?, '{}')`,
        params: [crypto.randomUUID(), userId, userId],
      },
    ]);
  } catch {
    return c.json({ error: 'Unable to create administrator account.', code: 'SETUP_FAILED' }, 400);
  }

  const cfg = getConfig();
  const session = await createSessionForUser(userId, c.req.header('user-agent'), getClientIp(c));
  setSessionCookie(c, session.rawCookieToken, cfg.sessionTtlMs);
  writeLog('AUDIT', 'Initial MoonPro administrator account created', { userId });

  return c.json(
    {
      sessionToken: session.rawBearerToken,
      expiresAt: session.expiresAt,
      user: {
        id: userId,
        email: normalizedEmail,
        username: cleanUsername,
        displayName: cleanDisplay,
        role: 'admin',
      },
    },
    201
  );
});

authRoutes.post('/register', authLimiter, async (c) => {
  const body = await readJsonBody<{
    email?: string;
    username?: string;
    displayName?: string;
    password?: string;
  }>(c);
  const { email, username, displayName, password } = body;

  if (!email || !password || String(password).length < 8) {
    return c.json(
      {
        error: 'Valid email and password (minimum 8 characters) are required.',
        code: 'VALIDATION_ERROR',
      },
      400
    );
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return c.json({ error: 'Invalid email address format.', code: 'VALIDATION_ERROR' }, 400);
  }

  const cleanUsername =
    String(username || normalizedEmail.split('@')[0])
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 40) || `user_${generateToken(3)}`;
  const cleanDisplay = String(displayName || cleanUsername).trim().slice(0, 60) || cleanUsername;
  const userId = crypto.randomUUID();
  const passwordHash = await hashPassword(String(password));

  const countRow = await dbFirst<{ c: number }>('SELECT COUNT(*) as c FROM users');
  const assignedRole: 'user' | 'admin' = Number(countRow?.c || 0) === 0 ? 'admin' : 'user';

  try {
    await dbBatch([
      {
        sql: `INSERT INTO users (id, email, username, display_name, password_hash, role)
              VALUES (?, ?, ?, ?, ?, ?)`,
        params: [userId, normalizedEmail, cleanUsername, cleanDisplay, passwordHash, assignedRole],
      },
      { sql: 'INSERT INTO user_settings (user_id) VALUES (?)', params: [userId] },
    ]);
  } catch {
    return c.json(
      {
        error: 'An account with that email or username already exists.',
        code: 'ACCOUNT_EXISTS',
      },
      409
    );
  }

  const cfg = getConfig();
  const session = await createSessionForUser(userId, c.req.header('user-agent'), getClientIp(c));
  setSessionCookie(c, session.rawCookieToken, cfg.sessionTtlMs);
  writeLog('INFO', 'User registered', { userId, role: assignedRole });

  return c.json(
    {
      sessionToken: session.rawBearerToken,
      expiresAt: session.expiresAt,
      user: {
        id: userId,
        email: normalizedEmail,
        username: cleanUsername,
        displayName: cleanDisplay,
        role: assignedRole,
      },
    },
    201
  );
});

authRoutes.post('/login', authLimiter, async (c) => {
  const body = await readJsonBody<{
    identifier?: string;
    email?: string;
    password?: string;
  }>(c);
  const { identifier, email, password } = body;
  const loginId = String(identifier || email || '').trim().toLowerCase();

  if (!loginId || !password) {
    return c.json({ error: 'Email/username and password are required.', code: 'VALIDATION_ERROR' }, 400);
  }

  const row = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM users WHERE lower(email) = ? OR lower(username) = ?',
    [loginId, loginId]
  );

  if (!row || !(await verifyPassword(String(password), String(row.password_hash)))) {
    return c.json({ error: 'Invalid credentials.', code: 'AUTHENTICATION_FAILED' }, 401);
  }

  if (Number(row.is_active) !== 1) {
    return c.json({ error: 'Account is disabled by administrator.', code: 'PERMISSION_DENIED' }, 403);
  }

  const cfg = getConfig();
  const session = await createSessionForUser(String(row.id), c.req.header('user-agent'), getClientIp(c));
  setSessionCookie(c, session.rawCookieToken, cfg.sessionTtlMs);
  writeLog('INFO', 'User signed in', { userId: String(row.id) });

  return c.json({
    sessionToken: session.rawBearerToken,
    expiresAt: session.expiresAt,
    user: {
      id: String(row.id),
      email: String(row.email),
      username: String(row.username),
      displayName: String(row.display_name),
      role: row.role as 'user' | 'admin',
    },
  });
});

authRoutes.post('/logout', async (c) => {
  const rawCookie = getCookie(c, 'moonpro_session') || '';
  if (rawCookie) {
    const h = await hashToken(rawCookie);
    await dbRun('DELETE FROM sessions WHERE token_hash = ?', [h]);
  }
  const authHeader = c.req.header('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token && !token.startsWith('mp_live_')) {
      const h = await hashToken(token);
      await dbRun('DELETE FROM sessions WHERE bearer_hash = ? OR token_hash = ?', [h, h]);
    }
  }
  clearSessionCookie(c);
  return c.json({ ok: true });
});

authRoutes.get('/me', requireAuth, (c) => {
  return c.json({ user: c.get('authUser') });
});

export default authRoutes;
