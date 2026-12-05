import { Hono } from 'hono';
import { dbAll, dbFirst, dbRun } from '../database/db.ts';
import { requireAdmin } from '../middleware/authMiddleware.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { createDatabaseBackup, listDatabaseBackups } from '../services/backupService.ts';
import { getCapabilitySnapshot } from '../services/capabilityService.ts';
import { readRecentLogs, writeLog } from '../services/logger.ts';
import {
  getBootstrapStatus,
  initializeModelBootstrap,
  readModelConfigFromDb,
  triggerModelBootstrapRetry,
  updateCustomModelUrl,
} from '../services/modelBootstrapService.ts';
import {
  type LocalModelRecord,
  registerModel,
  setModelLoadedState,
  updateModelConfig,
} from '../services/modelManager.ts';
import {
  refreshSystemPromptFromDb,
  updateSystemPrompt,
} from '../services/promptService.ts';
import { getStorageTelemetry } from '../services/storageService.ts';
import {
  installToolDependenciesByAdmin,
  listToolsWithAvailability,
  runToolHealthCheck,
  setToolEnabledByAdmin,
} from '../services/toolManager.ts';

const adminRoutes = new Hono<HonoAppEnv>();
adminRoutes.use('*', requireAdmin);

async function recordAdminAction(
  adminId: string,
  action: string,
  targetType: string,
  targetId: string | null,
  details: Record<string, unknown> = {}
): Promise<void> {
  await dbRun(
    `INSERT INTO admin_logs (id, admin_user_id, action, target_type, target_id, details_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [crypto.randomUUID(), adminId, action, targetType, targetId, JSON.stringify(details)]
  );
}

adminRoutes.get('/overview', async (c) => {
  const [prompt] = await Promise.all([refreshSystemPromptFromDb(), readModelConfigFromDb()]);
  const [snapshot, tools, storage, backups, users, jobs, auditLogs, serverLogs] = await Promise.all([
    getCapabilitySnapshot(),
    listToolsWithAvailability(),
    getStorageTelemetry(),
    listDatabaseBackups(),
    dbAll('SELECT id, email, username, display_name, role, is_active, created_at FROM users ORDER BY created_at DESC'),
    dbAll('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 50'),
    dbAll(
      `SELECT al.*, u.username as admin_username
       FROM admin_logs al
       JOIN users u ON u.id = al.admin_user_id
       ORDER BY al.created_at DESC LIMIT 60`
    ),
    readRecentLogs(80),
  ]);

  return c.json({
    snapshot,
    tools,
    storage,
    backups,
    prompt: {
      content: prompt.content,
      versionHash: prompt.versionHash,
      loadedAt: prompt.loadedAt,
      reloadCount: prompt.reloadCount,
      byteLength: prompt.byteLength,
      lineCount: prompt.lineCount,
    },
    users,
    jobs,
    auditLogs,
    serverLogs,
  });
});

adminRoutes.post('/backups', async (c) => {
  try {
    const backup = await createDatabaseBackup();
    await recordAdminAction(c.get('authUser')!.id, 'create_database_backup', 'database', backup.fileName, {
      sizeBytes: backup.sizeBytes,
      verified: backup.verified,
    });
    const [backups, storage] = await Promise.all([listDatabaseBackups(), getStorageTelemetry()]);
    return c.json({ backup, backups, storage }, 201);
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Database backup failed.',
        code: 'BACKUP_ERROR',
      },
      500
    );
  }
});

adminRoutes.get('/tools', async (c) => {
  const tools = await listToolsWithAvailability();
  return c.json({ tools });
});

adminRoutes.post('/tools/:id/health', async (c) => {
  try {
    const tool = await runToolHealthCheck(c.req.param('id'));
    return c.json({ tool });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Tool check failed.', code: 'NOT_FOUND' },
      404
    );
  }
});

adminRoutes.post('/tools/:id/install', async (c) => {
  try {
    const tool = await installToolDependenciesByAdmin(c.req.param('id'), c.get('authUser')!.id);
    return c.json({ tool });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Tool install failed.', code: 'TOOL_INSTALL_FAILED' },
      400
    );
  }
});

adminRoutes.patch('/tools/:id/toggle', async (c) => {
  try {
    const body = await readJsonBody<{ enabled?: boolean }>(c);
    const enabled = Boolean(body.enabled);
    const tool = await setToolEnabledByAdmin(c.req.param('id'), enabled, c.get('authUser')!.id);
    return c.json({ tool });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Tool toggle failed.', code: 'VALIDATION_ERROR' },
      400
    );
  }
});

adminRoutes.patch('/users/:id', async (c) => {
  const adminId = c.get('authUser')!.id;
  const targetId = c.req.param('id');
  const { role, isActive } = await readJsonBody<{ role?: string; isActive?: boolean }>(c);

  const target = await dbFirst<{ id: string; role: string }>(
    'SELECT id, role FROM users WHERE id = ?',
    [targetId]
  );
  if (!target) {
    return c.json({ error: 'User not found.', code: 'NOT_FOUND' }, 404);
  }

  if (target.id === adminId && (role === 'user' || isActive === false)) {
    return c.json(
      { error: 'Administrators cannot demote or disable their own active account.', code: 'VALIDATION_ERROR' },
      400
    );
  }

  const nextRole = role === 'admin' || role === 'user' ? role : target.role;
  const nextActive = isActive !== undefined ? (isActive ? 1 : 0) : 1;

  await dbRun("UPDATE users SET role = ?, is_active = ?, updated_at = datetime('now') WHERE id = ?", [
    nextRole,
    nextActive,
    target.id,
  ]);
  await recordAdminAction(adminId, 'update_user', 'user', target.id, {
    role: nextRole,
    isActive: Boolean(nextActive),
  });
  return c.json({ ok: true });
});

adminRoutes.put('/prompt', async (c) => {
  try {
    const body = await readJsonBody<{ content?: string }>(c);
    const adminId = c.get('authUser')!.id;
    const updated = await updateSystemPrompt(String(body.content || ''), adminId);
    await recordAdminAction(adminId, 'update_system_prompt', 'prompt', updated.versionHash);
    return c.json({ prompt: updated });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Prompt update failed.', code: 'VALIDATION_ERROR' },
      400
    );
  }
});

adminRoutes.post('/prompt/reload', async (c) => {
  try {
    const adminId = c.get('authUser')!.id;
    const reloaded = await refreshSystemPromptFromDb();
    await recordAdminAction(adminId, 'reload_system_prompt', 'prompt', reloaded.versionHash);
    return c.json({ prompt: reloaded });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Prompt reload failed.', code: 'PROMPT_ERROR' },
      500
    );
  }
});

adminRoutes.patch('/versions/:versionId', async (c) => {
  const versionId = c.req.param('versionId');
  const { status, badgeLabel } = await readJsonBody<{ status?: string; badgeLabel?: string }>(c);
  const validStatuses = new Set(['available', 'locked', 'coming_soon', 'disabled_by_admin']);
  if (!validStatuses.has(String(status))) {
    return c.json({ error: 'Invalid version status.', code: 'VALIDATION_ERROR' }, 400);
  }

  const label = badgeLabel
    ? String(badgeLabel).slice(0, 40)
    : status === 'available'
      ? 'Available version'
      : status === 'coming_soon'
        ? 'Coming soon'
        : 'Locked';

  const result = await dbRun(
    "UPDATE version_entitlements SET status = ?, badge_label = ?, updated_at = datetime('now') WHERE version_id = ?",
    [String(status), label, versionId]
  );

  if (result.changes === 0) {
    return c.json({ error: 'Version not found.', code: 'NOT_FOUND' }, 404);
  }

  await recordAdminAction(c.get('authUser')!.id, 'update_version_entitlement', 'version', versionId, {
    status,
    label,
  });
  return c.json({ ok: true });
});

adminRoutes.patch('/capabilities/:id', async (c) => {
  const capId = c.req.param('id');
  const { adminDisabled, reason } = await readJsonBody<{ adminDisabled?: boolean; reason?: string }>(c);
  await dbRun(
    `INSERT INTO capability_overrides (capability_id, admin_disabled, reason, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(capability_id) DO UPDATE SET
       admin_disabled = excluded.admin_disabled,
       reason = excluded.reason,
       updated_at = datetime('now')`,
    [capId, adminDisabled ? 1 : 0, reason ? String(reason).slice(0, 200) : null]
  );

  await recordAdminAction(c.get('authUser')!.id, 'toggle_capability', 'capability', capId, {
    adminDisabled: Boolean(adminDisabled),
  });
  return c.json({ ok: true });
});

adminRoutes.post('/models/register', async (c) => {
  try {
    const body = await readJsonBody<{
      name?: string;
      provider?: LocalModelRecord['provider'];
      modality?: LocalModelRecord['modality'];
      filePath?: string;
      endpointUrl?: string;
      contextLength?: number;
      ramRequiredMb?: number;
      capabilities?: string[];
    }>(c);
    if (!body.name || !body.provider || !body.modality) {
      return c.json({ error: 'name, provider, and modality are required.', code: 'VALIDATION_ERROR' }, 400);
    }
    const result = await registerModel(body as Parameters<typeof registerModel>[0]);
    await recordAdminAction(c.get('authUser')!.id, 'register_model', 'model', result.id, {
      name: body.name,
    });
    return c.json(result, 201);
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Model registration failed.', code: 'VALIDATION_ERROR' },
      400
    );
  }
});

adminRoutes.patch('/models/:id/config', async (c) => {
  try {
    const modelId = c.req.param('id');
    const body = await readJsonBody<{
      temperature?: number;
      top_p?: number;
      max_tokens?: number;
      context_length?: number;
    }>(c);
    await updateModelConfig(modelId, body);
    await recordAdminAction(c.get('authUser')!.id, 'update_model_config', 'model', modelId);
    return c.json({ ok: true });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Config update failed.', code: 'VALIDATION_ERROR' },
      400
    );
  }
});

adminRoutes.post('/models/:id/state', async (c) => {
  try {
    const modelId = c.req.param('id');
    const body = await readJsonBody<{ loaded?: boolean }>(c);
    const loaded = Boolean(body.loaded);
    await setModelLoadedState(modelId, loaded);
    await recordAdminAction(
      c.get('authUser')!.id,
      loaded ? 'load_model' : 'unload_model',
      'model',
      modelId
    );
    writeLog('AUDIT', `Model ${loaded ? 'loaded' : 'unloaded'}`, { modelId });
    return c.json({ ok: true });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Model state change failed.', code: 'MODEL_ERROR' },
      400
    );
  }
});

adminRoutes.get('/models/bootstrap/status', async (c) => {
  await initializeModelBootstrap();
  return c.json({ bootstrap: getBootstrapStatus() });
});

adminRoutes.patch('/models/bootstrap/config', async (c) => {
  try {
    const body = await readJsonBody<{ customModelUrl?: string }>(c);
    const customModelUrl = typeof body.customModelUrl === 'string' ? body.customModelUrl : '';
    const bootstrap = await updateCustomModelUrl(customModelUrl);
    await recordAdminAction(c.get('authUser')!.id, 'update_bootstrap_url', 'model', 'default', {
      usingDefaultUrl: bootstrap.usingDefaultUrl,
    });
    return c.json({ bootstrap });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Invalid custom model URL.',
        code: 'VALIDATION_ERROR',
      },
      400
    );
  }
});

adminRoutes.post('/models/bootstrap/retry', async (c) => {
  const bootstrap = await triggerModelBootstrapRetry();
  await recordAdminAction(c.get('authUser')!.id, 'trigger_model_bootstrap', 'model', 'default');
  return c.json({ bootstrap });
});

export default adminRoutes;
