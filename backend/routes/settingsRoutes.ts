import { Hono } from 'hono';
import { MAX_API_KEYS_PER_PROFILE } from '../config/env.ts';
import { dbAll, dbFirst, dbRun } from '../database/db.ts';
import { clearSessionCookie, requireAuth } from '../middleware/authMiddleware.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { generateToken, hashPassword, hashToken, verifyPassword } from '../security/auth.ts';
import { DEFAULT_AI_VERSION_ID, validateSelectableAiVersion } from '../services/aiVersionRegistry.ts';
import { writeLog } from '../services/logger.ts';

const settingsRoutes = new Hono<HonoAppEnv>();
settingsRoutes.use('*', requireAuth);

async function computeApiKeyQuota(userId: string): Promise<{ used: number; max: number; remaining: number }> {
  const countRow = await dbFirst<{ c: number }>(
    "SELECT COUNT(*) as c FROM api_keys WHERE user_id = ? AND status != 'deleted'",
    [userId]
  );
  const used = Number(countRow?.c || 0);
  return {
    used,
    max: MAX_API_KEYS_PER_PROFILE,
    remaining: Math.max(0, MAX_API_KEYS_PER_PROFILE - used),
  };
}

settingsRoutes.get('/', async (c) => {
  const userId = c.get('authUser')!.id;
  let settings = await dbFirst<Record<string, unknown>>('SELECT * FROM user_settings WHERE user_id = ?', [userId]);

  if (!settings) {
    await dbRun('INSERT INTO user_settings (user_id) VALUES (?)', [userId]);
    settings = (await dbFirst<Record<string, unknown>>('SELECT * FROM user_settings WHERE user_id = ?', [userId])) || {};
  }

  const rawAiVersion = settings.ai_version ? String(settings.ai_version) : DEFAULT_AI_VERSION_ID;
  const versionCheck = validateSelectableAiVersion(rawAiVersion);

  return c.json({
    settings: {
      theme: String(settings.theme || 'dark'),
      language: String(settings.language || 'en'),
      preferredModelId: settings.preferred_model_id ? String(settings.preferred_model_id) : null,
      aiVersion: versionCheck.valid ? versionCheck.entry.id : DEFAULT_AI_VERSION_ID,
      aiMode: settings.ai_mode === 'thinking' ? 'thinking' : 'fast',
      memoryEnabled: Boolean(settings.memory_enabled ?? 1),
      memoryPrivacyMode: String(settings.memory_privacy_mode || 'standard'),
      voiceInputEnabled: Boolean(settings.voice_input_enabled ?? 1),
      voiceTtsEnabled: Boolean(settings.voice_tts_enabled ?? 0),
      preferredVoice: String(settings.preferred_voice || 'default'),
      conversationPrivacy: String(settings.conversation_privacy || 'private'),
    },
  });
});

settingsRoutes.patch('/', async (c) => {
  const userId = c.get('authUser')!.id;
  const current = await dbFirst<Record<string, unknown>>('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
  const b = await readJsonBody<Record<string, unknown>>(c);

  let nextAiVersion =
    current?.ai_version && validateSelectableAiVersion(String(current.ai_version)).valid
      ? validateSelectableAiVersion(String(current.ai_version)).entry.id
      : DEFAULT_AI_VERSION_ID;

  if (b.aiVersion !== undefined && b.aiVersion !== null && String(b.aiVersion).trim() !== '') {
    const versionCheck = validateSelectableAiVersion(String(b.aiVersion));
    if (!versionCheck.valid) {
      return c.json(
        {
          error: versionCheck.error,
          code: versionCheck.code || 'MODEL_VERSION_UNAVAILABLE',
        },
        403
      );
    }
    nextAiVersion = versionCheck.entry.id;
  }

  const theme = b.theme === 'light' ? 'light' : b.theme === 'dark' ? 'dark' : String(current?.theme || 'dark');
  const language = b.language ? String(b.language).slice(0, 12) : String(current?.language || 'en');
  const preferredModelId =
    b.preferredModelId !== undefined
      ? b.preferredModelId
        ? String(b.preferredModelId)
        : null
      : current?.preferred_model_id ?? null;
  const aiMode =
    b.aiMode === 'thinking' || b.aiMode === 'fast'
      ? b.aiMode
      : current?.ai_mode === 'thinking'
        ? 'thinking'
        : 'fast';
  const memoryEnabled =
    b.memoryEnabled !== undefined ? (b.memoryEnabled ? 1 : 0) : Number(current?.memory_enabled ?? 1);
  const memoryPrivacyMode = b.memoryPrivacyMode
    ? String(b.memoryPrivacyMode).slice(0, 32)
    : String(current?.memory_privacy_mode || 'standard');
  const voiceInputEnabled =
    b.voiceInputEnabled !== undefined ? (b.voiceInputEnabled ? 1 : 0) : Number(current?.voice_input_enabled ?? 1);
  const voiceTtsEnabled =
    b.voiceTtsEnabled !== undefined ? (b.voiceTtsEnabled ? 1 : 0) : Number(current?.voice_tts_enabled ?? 0);
  const preferredVoice = b.preferredVoice
    ? String(b.preferredVoice).slice(0, 40)
    : String(current?.preferred_voice || 'default');
  const conversationPrivacy = b.conversationPrivacy
    ? String(b.conversationPrivacy).slice(0, 32)
    : String(current?.conversation_privacy || 'private');

  await dbRun(
    `UPDATE user_settings
     SET theme = ?, language = ?, preferred_model_id = ?, ai_version = ?, ai_mode = ?, memory_enabled = ?, memory_privacy_mode = ?,
         voice_input_enabled = ?, voice_tts_enabled = ?, preferred_voice = ?, conversation_privacy = ?,
         updated_at = datetime('now')
     WHERE user_id = ?`,
    [
      theme,
      language,
      preferredModelId,
      nextAiVersion,
      aiMode,
      memoryEnabled,
      memoryPrivacyMode,
      voiceInputEnabled,
      voiceTtsEnabled,
      preferredVoice,
      conversationPrivacy,
      userId,
    ]
  );

  if (b.displayName) {
    await dbRun("UPDATE users SET display_name = ?, updated_at = datetime('now') WHERE id = ?", [
      String(b.displayName).trim().slice(0, 60),
      userId,
    ]);
  }

  return c.json({ ok: true, aiMode, aiVersion: nextAiVersion });
});

settingsRoutes.post('/password', async (c) => {
  const userId = c.get('authUser')!.id;
  const { currentPassword, newPassword } = await readJsonBody<{
    currentPassword?: string;
    newPassword?: string;
  }>(c);
  if (!currentPassword || !newPassword || String(newPassword).length < 8) {
    return c.json(
      { error: 'Current password and new password (min 8 chars) are required.', code: 'VALIDATION_ERROR' },
      400
    );
  }
  const user = await dbFirst<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', [userId]);
  if (!user || !(await verifyPassword(String(currentPassword), user.password_hash))) {
    return c.json({ error: 'Current password is incorrect.', code: 'AUTHENTICATION_FAILED' }, 401);
  }
  const nextHash = await hashPassword(String(newPassword));
  await dbRun("UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?", [nextHash, userId]);
  return c.json({ ok: true });
});

settingsRoutes.get('/api-keys', async (c) => {
  const userId = c.get('authUser')!.id;
  const q = c.req.query('includeDeleted');
  const includeDeleted = q === '1' || q === 'true';
  const rows = await dbAll<Record<string, unknown>>(
    `SELECT id, name, key_prefix, scopes, rate_limit_per_min,
            CASE
              WHEN deleted_at IS NOT NULL OR status = 'deleted' THEN 'deleted'
              WHEN revoked_at IS NOT NULL OR status = 'revoked' THEN 'revoked'
              ELSE 'active'
            END as status,
            last_used_at, revoked_at, deleted_at, created_at
     FROM api_keys
     WHERE user_id = ? ${includeDeleted ? '' : "AND status != 'deleted' AND deleted_at IS NULL"}
     ORDER BY created_at DESC, rowid DESC`,
    [userId]
  );

  const apiKeys = rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    keyPrefix: String(row.key_prefix),
    scopes: String(row.scopes),
    rateLimitPerMin: Number(row.rate_limit_per_min || 60),
    status: String(row.status) as 'active' | 'revoked' | 'deleted',
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    deletedAt: row.deleted_at ? String(row.deleted_at) : null,
    createdAt: String(row.created_at),
  }));

  return c.json({
    apiKeys,
    quota: await computeApiKeyQuota(userId),
  });
});

settingsRoutes.post('/api-keys', async (c) => {
  const userId = c.get('authUser')!.id;
  const { name, scopes = 'chat,files,projects' } = await readJsonBody<{
    name?: string;
    scopes?: string;
  }>(c);
  const cleanName = String(name || 'Developer Key').trim().slice(0, 80) || 'Developer Key';
  const cleanScopes =
    String(scopes || 'chat,files,projects')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .join(',')
      .slice(0, 150) || 'chat,files,projects';

  const rawKey = `mp_live_${generateToken(24)}`;
  const keyHash = await hashToken(rawKey);
  const keyPrefix = rawKey.slice(0, 15);
  const id = crypto.randomUUID();

  try {
    const insertRes = await dbRun(
      `INSERT INTO api_keys (id, user_id, name, key_prefix, key_hash, scopes, status)
       SELECT ?, ?, ?, ?, ?, ?, 'active'
       WHERE (SELECT COUNT(*) FROM api_keys WHERE user_id = ? AND status != 'deleted' AND deleted_at IS NULL) < ?`,
      [id, userId, cleanName, keyPrefix, keyHash, cleanScopes, userId, MAX_API_KEYS_PER_PROFILE]
    );

    if (insertRes.changes === 0) {
      return c.json(
        {
          error: `You have reached the maximum of ${MAX_API_KEYS_PER_PROFILE} API keys. Delete an existing key before creating another.`,
          code: 'API_KEY_LIMIT_REACHED',
          quota: await computeApiKeyQuota(userId),
        },
        409
      );
    }

    const row = await dbFirst<Record<string, unknown>>(
      'SELECT id, name, key_prefix, scopes, rate_limit_per_min, status, last_used_at, revoked_at, deleted_at, created_at FROM api_keys WHERE id = ?',
      [id]
    );

    writeLog('AUDIT', 'Created MoonPro developer API key', {
      userId,
      keyId: id,
      keyPrefix,
    });

    return c.json(
      {
        apiKey: {
          id,
          name: cleanName,
          keyPrefix,
          rawKey,
          scopes: cleanScopes,
          status: 'active',
          created_at: String(row?.created_at || new Date().toISOString()),
        },
        quota: await computeApiKeyQuota(userId),
      },
      201
    );
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Unable to create API key.',
        code: 'INTERNAL_ERROR',
      },
      500
    );
  }
});

settingsRoutes.post('/api-keys/:id/revoke', async (c) => {
  const userId = c.get('authUser')!.id;
  const keyId = c.req.param('id');
  const result = await dbRun(
    "UPDATE api_keys SET status = 'revoked', revoked_at = datetime('now') WHERE id = ? AND user_id = ? AND status = 'active' AND revoked_at IS NULL AND deleted_at IS NULL",
    [keyId, userId]
  );
  if (result.changes === 0) {
    return c.json({ error: 'Active API key not found.', code: 'NOT_FOUND' }, 404);
  }
  writeLog('AUDIT', 'Revoked MoonPro developer API key', { userId, keyId });
  return c.json({ ok: true, quota: await computeApiKeyQuota(userId) });
});

settingsRoutes.delete('/api-keys/:id', async (c) => {
  const userId = c.get('authUser')!.id;
  const keyId = c.req.param('id');
  const result = await dbRun(
    "UPDATE api_keys SET status = 'deleted', deleted_at = datetime('now'), revoked_at = COALESCE(revoked_at, datetime('now')) WHERE id = ? AND user_id = ? AND status != 'deleted' AND deleted_at IS NULL",
    [keyId, userId]
  );
  if (result.changes === 0) {
    return c.json({ error: 'API key not found or already deleted.', code: 'NOT_FOUND' }, 404);
  }
  writeLog('AUDIT', 'Deleted MoonPro developer API key', { userId, keyId });
  return c.json({ ok: true, quota: await computeApiKeyQuota(userId) });
});

settingsRoutes.get('/export-data', async (c) => {
  const authUser = c.get('authUser')!;
  const uid = authUser.id;
  const [settings, conversations, messages, projects, memories, assistants] = await Promise.all([
    dbFirst('SELECT * FROM user_settings WHERE user_id = ?', [uid]),
    dbAll('SELECT * FROM conversations WHERE user_id = ?', [uid]),
    dbAll('SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = ?', [uid]),
    dbAll('SELECT * FROM projects WHERE user_id = ?', [uid]),
    dbAll('SELECT id, project_id, category, content, is_active, created_at FROM memories WHERE user_id = ?', [uid]),
    dbAll('SELECT * FROM custom_assistants WHERE user_id = ?', [uid]),
  ]);

  const payload = {
    exportedAt: new Date().toISOString(),
    user: authUser,
    settings,
    conversations,
    messages,
    projects,
    memories,
    assistants,
  };

  return c.newResponse(JSON.stringify(payload, null, 2), 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': 'attachment; filename="moonpro-account-export.json"',
  });
});

settingsRoutes.delete('/account', async (c) => {
  const userId = c.get('authUser')!.id;
  const { password } = await readJsonBody<{ password?: string }>(c);
  const user = await dbFirst<{ password_hash: string; role: string }>(
    'SELECT password_hash, role FROM users WHERE id = ?',
    [userId]
  );
  if (!user || !(await verifyPassword(String(password || ''), user.password_hash))) {
    return c.json({ error: 'Password confirmation failed.', code: 'AUTHENTICATION_FAILED' }, 401);
  }
  if (user.role === 'admin') {
    const adminCount = await dbFirst<{ c: number }>("SELECT COUNT(*) as c FROM users WHERE role = 'admin'");
    if (Number(adminCount?.c || 0) <= 1) {
      return c.json({ error: 'Cannot delete the sole administrator account.', code: 'LAST_ADMIN' }, 400);
    }
  }
  await dbRun('DELETE FROM users WHERE id = ?', [userId]);
  clearSessionCookie(c);
  return c.json({ ok: true });
});

export default settingsRoutes;
