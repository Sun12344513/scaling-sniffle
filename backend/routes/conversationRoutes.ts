import { Hono } from 'hono';
import { dbAll, dbFirst, dbRun } from '../database/db.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { DEFAULT_AI_VERSION_ID, validateSelectableAiVersion } from '../services/aiVersionRegistry.ts';

const conversationRoutes = new Hono<HonoAppEnv>();
conversationRoutes.use('*', requireAuth);

conversationRoutes.get('/', async (c) => {
  const userId = c.get('authUser')!.id;
  const search = String(c.req.query('q') || '').trim();
  const archived = c.req.query('archived') === '1' ? 1 : 0;
  const projectId = c.req.query('projectId') ? String(c.req.query('projectId')) : null;

  let sql = `
    SELECT c.*,
      (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) as message_count,
      (SELECT content FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) as last_message
    FROM conversations c
    WHERE c.user_id = ? AND c.is_archived = ?
  `;
  const params: unknown[] = [userId, archived];

  if (projectId) {
    sql += ' AND c.project_id = ?';
    params.push(projectId);
  }
  if (search) {
    sql += ` AND (c.title LIKE ? OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.content LIKE ?))`;
    params.push(`%${search}%`, `%${search}%`);
  }

  sql += ' ORDER BY c.is_pinned DESC, c.updated_at DESC LIMIT 200';
  const rows = await dbAll<Record<string, unknown>>(sql, params);

  return c.json({
    conversations: rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      projectId: r.project_id ? String(r.project_id) : null,
      assistantId: r.assistant_id ? String(r.assistant_id) : null,
      versionTier: String(r.version_tier),
      modelId: r.model_id ? String(r.model_id) : null,
      aiVersion: r.ai_version ? String(r.ai_version) : DEFAULT_AI_VERSION_ID,
      aiMode: r.ai_mode === 'thinking' || r.ai_mode === 'fast' ? String(r.ai_mode) : null,
      isPinned: Boolean(r.is_pinned),
      isArchived: Boolean(r.is_archived),
      messageCount: Number(r.message_count || 0),
      lastMessagePreview: r.last_message ? String(r.last_message).slice(0, 120) : '',
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    })),
  });
});

conversationRoutes.post('/', async (c) => {
  const userId = c.get('authUser')!.id;
  const { title, projectId, assistantId, modelId, aiMode, aiVersion } = await readJsonBody<{
    title?: string;
    projectId?: string | null;
    assistantId?: string | null;
    modelId?: string | null;
    aiMode?: string | null;
    aiVersion?: string | null;
  }>(c);
  const validAiMode = aiMode === 'thinking' || aiMode === 'fast' ? aiMode : null;
  let validAiVersion: string | null = null;
  if (aiVersion !== undefined && aiVersion !== null && String(aiVersion).trim() !== '') {
    const check = validateSelectableAiVersion(String(aiVersion));
    if (!check.valid) {
      return c.json({ error: check.error, code: check.code || 'MODEL_VERSION_UNAVAILABLE' }, 403);
    }
    validAiVersion = check.entry.id;
  }

  if (projectId) {
    const owned = await dbFirst('SELECT id FROM projects WHERE id = ? AND user_id = ?', [
      String(projectId),
      userId,
    ]);
    if (!owned) {
      return c.json({ error: 'Project not found.', code: 'NOT_FOUND' }, 404);
    }
  }

  if (assistantId) {
    const ownedAst = await dbFirst('SELECT id FROM custom_assistants WHERE id = ? AND user_id = ?', [
      String(assistantId),
      userId,
    ]);
    if (!ownedAst) {
      return c.json({ error: 'Custom assistant not found.', code: 'NOT_FOUND' }, 404);
    }
  }

  const id = crypto.randomUUID();
  const cleanTitle = String(title || 'New Conversation').trim().slice(0, 140) || 'New Conversation';

  await dbRun(
    `INSERT INTO conversations (id, user_id, project_id, assistant_id, title, version_tier, model_id, ai_mode, ai_version)
     VALUES (?, ?, ?, ?, ?, 'moonpro', ?, ?, ?)`,
    [id, userId, projectId || null, assistantId || null, cleanTitle, modelId || null, validAiMode, validAiVersion]
  );

  return c.json(
    {
      conversation: {
        id,
        title: cleanTitle,
        projectId: projectId || null,
        assistantId: assistantId || null,
        versionTier: 'moonpro',
        modelId: modelId || null,
        aiVersion: validAiVersion || DEFAULT_AI_VERSION_ID,
        aiMode: validAiMode,
        isPinned: false,
        isArchived: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    },
    201
  );
});

conversationRoutes.get('/:id', async (c) => {
  const userId = c.get('authUser')!.id;
  const convId = c.req.param('id');
  const conv = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM conversations WHERE id = ? AND user_id = ?',
    [convId, userId]
  );

  if (!conv) {
    return c.json({ error: 'Conversation not found.', code: 'NOT_FOUND' }, 404);
  }

  const msgs = await dbAll<Record<string, unknown>>(
    'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC',
    [conv.id]
  );

  return c.json({
    conversation: {
      id: String(conv.id),
      title: String(conv.title),
      projectId: conv.project_id ? String(conv.project_id) : null,
      assistantId: conv.assistant_id ? String(conv.assistant_id) : null,
      versionTier: String(conv.version_tier),
      modelId: conv.model_id ? String(conv.model_id) : null,
      aiVersion: conv.ai_version ? String(conv.ai_version) : DEFAULT_AI_VERSION_ID,
      aiMode: conv.ai_mode === 'thinking' || conv.ai_mode === 'fast' ? String(conv.ai_mode) : null,
      isPinned: Boolean(conv.is_pinned),
      isArchived: Boolean(conv.is_archived),
      createdAt: String(conv.created_at),
      updatedAt: String(conv.updated_at),
    },
    messages: msgs.map((m) => ({
      id: String(m.id),
      conversationId: String(m.conversation_id),
      role: String(m.role),
      content: String(m.content),
      attachments: JSON.parse(String(m.attachments_json || '[]')),
      metadata: JSON.parse(String(m.metadata_json || '{}')),
      feedback: m.feedback ? String(m.feedback) : null,
      createdAt: String(m.created_at),
      updatedAt: String(m.updated_at),
    })),
  });
});

conversationRoutes.patch('/:id', async (c) => {
  const userId = c.get('authUser')!.id;
  const convId = c.req.param('id');
  const conv = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM conversations WHERE id = ? AND user_id = ?',
    [convId, userId]
  );
  if (!conv) {
    return c.json({ error: 'Conversation not found.', code: 'NOT_FOUND' }, 404);
  }

  const body = await readJsonBody<Record<string, unknown>>(c);
  const title = body.title !== undefined ? String(body.title).trim().slice(0, 140) : String(conv.title);
  const isPinned = body.isPinned !== undefined ? (body.isPinned ? 1 : 0) : Number(conv.is_pinned);
  const isArchived = body.isArchived !== undefined ? (body.isArchived ? 1 : 0) : Number(conv.is_archived);
  const modelId = body.modelId !== undefined ? body.modelId : conv.model_id;
  const aiMode = body.aiMode === 'thinking' || body.aiMode === 'fast' ? body.aiMode : conv.ai_mode;
  let aiVersion = conv.ai_version || null;
  if (body.aiVersion !== undefined && body.aiVersion !== null && String(body.aiVersion).trim() !== '') {
    const check = validateSelectableAiVersion(String(body.aiVersion));
    if (!check.valid) {
      return c.json({ error: check.error, code: check.code || 'MODEL_VERSION_UNAVAILABLE' }, 403);
    }
    aiVersion = check.entry.id;
  }

  await dbRun(
    `UPDATE conversations
     SET title = ?, is_pinned = ?, is_archived = ?, model_id = ?, ai_mode = ?, ai_version = ?, updated_at = datetime('now')
     WHERE id = ? AND user_id = ?`,
    [title || 'Untitled Conversation', isPinned, isArchived, modelId || null, aiMode || null, aiVersion, conv.id, userId]
  );

  return c.json({ ok: true, aiVersion: aiVersion || DEFAULT_AI_VERSION_ID });
});

conversationRoutes.delete('/:id', async (c) => {
  const userId = c.get('authUser')!.id;
  const result = await dbRun('DELETE FROM conversations WHERE id = ? AND user_id = ?', [
    c.req.param('id'),
    userId,
  ]);
  if (result.changes === 0) {
    return c.json({ error: 'Conversation not found.', code: 'NOT_FOUND' }, 404);
  }
  return c.json({ ok: true });
});

conversationRoutes.get('/:id/export', async (c) => {
  const userId = c.get('authUser')!.id;
  const format = String(c.req.query('format') || 'json').toLowerCase();
  const conv = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM conversations WHERE id = ? AND user_id = ?',
    [c.req.param('id'), userId]
  );
  if (!conv) {
    return c.json({ error: 'Conversation not found.', code: 'NOT_FOUND' }, 404);
  }
  const msgs = await dbAll<{ role: string; content: string; created_at: string }>(
    'SELECT role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC',
    [conv.id]
  );

  if (format === 'md' || format === 'markdown') {
    const md = [
      `# ${String(conv.title)}`,
      `Exported from MoonPro on ${new Date().toISOString()}`,
      '',
      ...msgs.map((m) => `### ${m.role.toUpperCase()} (${m.created_at})\n\n${m.content}\n`),
    ].join('\n');
    return c.newResponse(md, 200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="conversation-${conv.id}.md"`,
    });
  }

  return c.newResponse(JSON.stringify({ conversation: conv, messages: msgs }, null, 2), 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="conversation-${conv.id}.json"`,
  });
});

conversationRoutes.patch('/:convId/messages/:msgId', async (c) => {
  const userId = c.get('authUser')!.id;
  const convId = c.req.param('convId');
  const msgId = c.req.param('msgId');
  const conv = await dbFirst('SELECT id FROM conversations WHERE id = ? AND user_id = ?', [convId, userId]);
  if (!conv) {
    return c.json({ error: 'Conversation not found.', code: 'NOT_FOUND' }, 404);
  }

  const msg = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM messages WHERE id = ? AND conversation_id = ?',
    [msgId, convId]
  );
  if (!msg) {
    return c.json({ error: 'Message not found.', code: 'NOT_FOUND' }, 404);
  }

  const body = await readJsonBody<{ feedback?: string | null; content?: string }>(c);
  if (body.feedback !== undefined) {
    const fb = body.feedback === 'up' || body.feedback === 'down' ? body.feedback : null;
    await dbRun("UPDATE messages SET feedback = ?, updated_at = datetime('now') WHERE id = ?", [fb, msg.id]);
  }

  if (body.content !== undefined && msg.role === 'user') {
    const nextContent = String(body.content).trim();
    if (!nextContent) {
      return c.json({ error: 'Message content cannot be empty.', code: 'VALIDATION_ERROR' }, 400);
    }
    await dbRun("UPDATE messages SET content = ?, updated_at = datetime('now') WHERE id = ?", [
      nextContent,
      msg.id,
    ]);
  }

  return c.json({ ok: true });
});

conversationRoutes.delete('/:convId/messages/:msgId', async (c) => {
  const userId = c.get('authUser')!.id;
  const convId = c.req.param('convId');
  const msgId = c.req.param('msgId');
  const conv = await dbFirst('SELECT id FROM conversations WHERE id = ? AND user_id = ?', [convId, userId]);
  if (!conv) {
    return c.json({ error: 'Conversation not found.', code: 'NOT_FOUND' }, 404);
  }
  const result = await dbRun('DELETE FROM messages WHERE id = ? AND conversation_id = ?', [msgId, convId]);
  if (result.changes === 0) {
    return c.json({ error: 'Message not found.', code: 'NOT_FOUND' }, 404);
  }
  return c.json({ ok: true });
});

export default conversationRoutes;
