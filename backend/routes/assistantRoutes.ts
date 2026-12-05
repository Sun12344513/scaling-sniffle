import { Hono } from 'hono';
import { dbAll, dbBatch, dbFirst, dbRun } from '../database/db.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { TOOL_REGISTRY } from '../services/toolManager.ts';

const assistantRoutes = new Hono<HonoAppEnv>();
assistantRoutes.use('*', requireAuth);

const VALID_TOOL_NAMES = new Set(TOOL_REGISTRY.filter((t) => t.permission === 'user').map((t) => t.name));

assistantRoutes.get('/', async (c) => {
  const userId = c.get('authUser')!.id;
  const [rows, toolRows] = await Promise.all([
    dbAll<Record<string, unknown>>(
      'SELECT * FROM custom_assistants WHERE user_id = ? ORDER BY updated_at DESC',
      [userId]
    ),
    dbAll<{ assistant_id: string; tool_name: string; is_allowed: number }>(
      `SELECT at.assistant_id, at.tool_name, at.is_allowed
       FROM assistant_tools at
       JOIN custom_assistants ca ON ca.id = at.assistant_id
       WHERE ca.user_id = ?`,
      [userId]
    ),
  ]);

  const toolsByAst = new Map<string, string[]>();
  for (const t of toolRows) {
    if (!t.is_allowed) continue;
    const list = toolsByAst.get(t.assistant_id) || [];
    list.push(t.tool_name);
    toolsByAst.set(t.assistant_id, list);
  }

  return c.json({
    assistants: rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description || ''),
      instructions: String(r.instructions || ''),
      modelId: r.model_id ? String(r.model_id) : null,
      isEnabled: Boolean(r.is_enabled),
      tools: toolsByAst.get(String(r.id)) || [],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    })),
  });
});

assistantRoutes.post('/', async (c) => {
  const body = await readJsonBody<{
    name?: string;
    description?: string;
    instructions?: string;
    modelId?: string | null;
    tools?: unknown[];
  }>(c);
  const { name, description, instructions, modelId, tools = [] } = body;
  const cleanName = String(name || '').trim().slice(0, 100);
  if (!cleanName) {
    return c.json({ error: 'Assistant name is required.', code: 'VALIDATION_ERROR' }, 400);
  }

  const allowedTools = (Array.isArray(tools) ? tools : [])
    .map(String)
    .filter((t) => VALID_TOOL_NAMES.has(t));

  const id = crypto.randomUUID();
  const statements: Array<{ sql: string; params: unknown[] }> = [
    {
      sql: `INSERT INTO custom_assistants (id, user_id, name, description, instructions, model_id, is_enabled)
            VALUES (?, ?, ?, ?, ?, ?, 1)`,
      params: [
        id,
        c.get('authUser')!.id,
        cleanName,
        String(description || '').slice(0, 500),
        String(instructions || '').slice(0, 8000),
        modelId ? String(modelId) : null,
      ],
    },
    ...allowedTools.map((toolName) => ({
      sql: 'INSERT INTO assistant_tools (id, assistant_id, tool_name, is_allowed) VALUES (?, ?, ?, 1)',
      params: [crypto.randomUUID(), id, toolName],
    })),
  ];

  await dbBatch(statements);

  return c.json(
    {
      assistant: {
        id,
        name: cleanName,
        description: String(description || ''),
        instructions: String(instructions || ''),
        modelId: modelId ? String(modelId) : null,
        isEnabled: true,
        tools: allowedTools,
      },
    },
    201
  );
});

assistantRoutes.patch('/:id', async (c) => {
  const assistantId = c.req.param('id');
  const userId = c.get('authUser')!.id;
  const existing = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM custom_assistants WHERE id = ? AND user_id = ?',
    [assistantId, userId]
  );
  if (!existing) {
    return c.json({ error: 'Assistant not found.', code: 'NOT_FOUND' }, 404);
  }

  const body = await readJsonBody<{
    name?: string;
    description?: string;
    instructions?: string;
    modelId?: string | null;
    isEnabled?: boolean;
    tools?: unknown[];
  }>(c);

  const name = body.name !== undefined ? String(body.name).trim().slice(0, 100) : String(existing.name);
  const description =
    body.description !== undefined ? String(body.description).slice(0, 500) : String(existing.description);
  const instructions =
    body.instructions !== undefined ? String(body.instructions).slice(0, 8000) : String(existing.instructions);
  const modelId =
    body.modelId !== undefined ? (body.modelId ? String(body.modelId) : null) : existing.model_id;
  const isEnabled =
    body.isEnabled !== undefined ? (body.isEnabled ? 1 : 0) : Number(existing.is_enabled);

  const statements: Array<{ sql: string; params: unknown[] }> = [
    {
      sql: `UPDATE custom_assistants
            SET name = ?, description = ?, instructions = ?, model_id = ?, is_enabled = ?, updated_at = datetime('now')
            WHERE id = ? AND user_id = ?`,
      params: [name || String(existing.name), description, instructions, modelId, isEnabled, existing.id, userId],
    },
  ];

  if (Array.isArray(body.tools)) {
    statements.push({
      sql: 'DELETE FROM assistant_tools WHERE assistant_id = ?',
      params: [existing.id],
    });
    for (const t of body.tools.map(String).filter((x) => VALID_TOOL_NAMES.has(x))) {
      statements.push({
        sql: 'INSERT INTO assistant_tools (id, assistant_id, tool_name, is_allowed) VALUES (?, ?, ?, 1)',
        params: [crypto.randomUUID(), existing.id, t],
      });
    }
  }

  await dbBatch(statements);
  return c.json({ ok: true });
});

assistantRoutes.delete('/:id', async (c) => {
  const result = await dbRun('DELETE FROM custom_assistants WHERE id = ? AND user_id = ?', [
    c.req.param('id'),
    c.get('authUser')!.id,
  ]);
  if (result.changes === 0) {
    return c.json({ error: 'Assistant not found.', code: 'NOT_FOUND' }, 404);
  }
  return c.json({ ok: true });
});

export default assistantRoutes;
