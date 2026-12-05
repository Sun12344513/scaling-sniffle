import { Hono } from 'hono';
import { InferenceUnavailableError, streamLocalChat } from '../../services/text-engine/index.ts';
import { dbAll, dbFirst, dbRun } from '../database/db.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { sanitizeFilename } from '../security/auth.ts';

const workspaceRoutes = new Hono<HonoAppEnv>();
workspaceRoutes.use('*', requireAuth);

workspaceRoutes.get('/', async (c) => {
  const rows = await dbAll<Record<string, unknown>>(
    'SELECT * FROM workspace_files WHERE user_id = ? ORDER BY updated_at DESC',
    [c.get('authUser')!.id]
  );

  return c.json({
    files: rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      language: String(r.language),
      mode: String(r.mode) as 'code' | 'document',
      content: String(r.content),
      versionHistory: JSON.parse(String(r.version_history_json || '[]')),
      projectId: r.project_id ? String(r.project_id) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    })),
  });
});

workspaceRoutes.post('/', async (c) => {
  const body = await readJsonBody<{
    name?: string;
    language?: string;
    mode?: string;
    content?: string;
    projectId?: string | null;
  }>(c);
  const { name, language = 'typescript', mode = 'code', content = '', projectId = null } = body;
  const cleanName = sanitizeFilename(String(name || 'untitled.ts'));
  const validMode = mode === 'document' ? 'document' : 'code';
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  await dbRun(
    `INSERT INTO workspace_files (id, user_id, project_id, name, language, mode, content, version_history_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, '[]')`,
    [id, c.get('authUser')!.id, projectId || null, cleanName, String(language).slice(0, 32), validMode, String(content)]
  );

  return c.json(
    {
      file: {
        id,
        name: cleanName,
        language: String(language),
        mode: validMode,
        content: String(content),
        versionHistory: [],
        projectId: projectId || null,
        createdAt: now,
        updatedAt: now,
      },
    },
    201
  );
});

workspaceRoutes.patch('/:id', async (c) => {
  const fileId = c.req.param('id');
  const userId = c.get('authUser')!.id;
  const existing = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM workspace_files WHERE id = ? AND user_id = ?',
    [fileId, userId]
  );
  if (!existing) {
    return c.json({ error: 'Workspace file not found.', code: 'NOT_FOUND' }, 404);
  }

  const body = await readJsonBody<{
    name?: string;
    language?: string;
    content?: string;
    saveSnapshot?: boolean;
  }>(c);

  const name = body.name !== undefined ? sanitizeFilename(String(body.name)) : String(existing.name);
  const language =
    body.language !== undefined ? String(body.language).slice(0, 32) : String(existing.language);
  const content = body.content !== undefined ? String(body.content) : String(existing.content);

  let history = JSON.parse(String(existing.version_history_json || '[]')) as Array<{
    savedAt: string;
    content: string;
  }>;
  if (body.saveSnapshot && content !== existing.content) {
    history = [{ savedAt: new Date().toISOString(), content: String(existing.content) }, ...history].slice(0, 12);
  }

  await dbRun(
    `UPDATE workspace_files
     SET name = ?, language = ?, content = ?, version_history_json = ?, updated_at = datetime('now')
     WHERE id = ? AND user_id = ?`,
    [name, language, content, JSON.stringify(history), existing.id, userId]
  );

  return c.json({ ok: true, versionHistory: history });
});

workspaceRoutes.delete('/:id', async (c) => {
  const result = await dbRun('DELETE FROM workspace_files WHERE id = ? AND user_id = ?', [
    c.req.param('id'),
    c.get('authUser')!.id,
  ]);
  if (result.changes === 0) {
    return c.json({ error: 'Workspace file not found.', code: 'NOT_FOUND' }, 404);
  }
  return c.json({ ok: true });
});

workspaceRoutes.post('/:id/assist', async (c) => {
  const existing = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM workspace_files WHERE id = ? AND user_id = ?',
    [c.req.param('id'), c.get('authUser')!.id]
  );
  if (!existing) {
    return c.json({ error: 'Workspace file not found.', code: 'NOT_FOUND' }, 404);
  }

  const body = await readJsonBody<{
    action?: string;
    instruction?: string;
    modelId?: string;
  }>(c);
  const { action = 'explain', instruction = '', modelId } = body;
  const promptText = [
    `Workspace File: ${String(existing.name)} (${String(existing.language)})`,
    `Requested Action: ${String(action)}`,
    instruction ? `User Instruction: ${String(instruction)}` : '',
    'Current File Content:',
    '```',
    String(existing.content).slice(0, 12000),
    '```',
    action === 'edit' || action === 'refactor' || action === 'rewrite'
      ? 'Return the proposed updated file content clearly inside a fenced code block so the user can review and apply it.'
      : 'Provide a clear explanation or debugging suggestions without pretending the code was executed.',
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    let output = '';
    const result = await streamLocalChat({
      messages: [{ role: 'user', content: promptText }],
      modelId: modelId ? String(modelId) : null,
      onToken: (t) => {
        output += t;
      },
    });
    return c.json({
      proposal: output || result.content,
      modelId: result.modelId,
      appliedAutomatically: false,
    });
  } catch (err) {
    const isUnavailable = err instanceof InferenceUnavailableError;
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Local inference unavailable.',
        code: isUnavailable ? err.code : 'MODEL_UNAVAILABLE',
        remediation: isUnavailable ? err.remediation : 'Ensure a local model is active.',
      },
      503
    );
  }
});

export default workspaceRoutes;
