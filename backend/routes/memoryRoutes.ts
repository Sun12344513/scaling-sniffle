import { Hono } from 'hono';
import { generateLocalEmbedding, scoreTextSimilarity } from '../../services/embedding-engine/index.ts';
import { dbAll, dbFirst, dbRun } from '../database/db.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';

const memoryRoutes = new Hono<HonoAppEnv>();
memoryRoutes.use('*', requireAuth);

memoryRoutes.get('/', async (c) => {
  const userId = c.get('authUser')!.id;
  const projectId = c.req.query('projectId') ? String(c.req.query('projectId')) : null;
  const query = String(c.req.query('q') || '').trim();

  const rows = projectId
    ? await dbAll<Record<string, unknown>>(
        'SELECT * FROM memories WHERE user_id = ? AND project_id = ? ORDER BY updated_at DESC',
        [userId, projectId]
      )
    : await dbAll<Record<string, unknown>>(
        'SELECT * FROM memories WHERE user_id = ? ORDER BY updated_at DESC',
        [userId]
      );

  let mapped = rows.map((r) => ({
    id: String(r.id),
    projectId: r.project_id ? String(r.project_id) : null,
    category: String(r.category),
    content: String(r.content),
    isActive: Boolean(r.is_active),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    score: query ? scoreTextSimilarity(query, String(r.content), r.embedding_json ? String(r.embedding_json) : null) : 1,
  }));

  if (query) {
    mapped = mapped
      .filter((m) => m.score > 0 || m.content.toLowerCase().includes(query.toLowerCase()))
      .sort((a, b) => b.score - a.score);
  }

  return c.json({ memories: mapped });
});

memoryRoutes.post('/', async (c) => {
  const userId = c.get('authUser')!.id;
  const { content, category = 'preference', projectId = null } = await readJsonBody<{
    content?: string;
    category?: string;
    projectId?: string | null;
  }>(c);
  const clean = String(content || '').trim().slice(0, 2000);
  if (!clean) {
    return c.json({ error: 'Memory content cannot be empty.', code: 'VALIDATION_ERROR' }, 400);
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

  const embedding = await generateLocalEmbedding(clean);
  const id = crypto.randomUUID();
  await dbRun(
    `INSERT INTO memories (id, user_id, project_id, category, content, embedding_json, is_active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
    [id, userId, projectId || null, String(category).slice(0, 40), clean, JSON.stringify(embedding)]
  );

  return c.json(
    {
      memory: {
        id,
        projectId: projectId || null,
        category: String(category),
        content: clean,
        isActive: true,
        embeddingMode: embedding.mode,
        createdAt: new Date().toISOString(),
      },
    },
    201
  );
});

memoryRoutes.patch('/:id', async (c) => {
  const userId = c.get('authUser')!.id;
  const existing = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM memories WHERE id = ? AND user_id = ?',
    [c.req.param('id'), userId]
  );
  if (!existing) {
    return c.json({ error: 'Memory not found.', code: 'NOT_FOUND' }, 404);
  }

  const body = await readJsonBody<{ content?: string; isActive?: boolean; category?: string }>(c);
  const content =
    body.content !== undefined ? String(body.content).trim().slice(0, 2000) : String(existing.content);
  const isActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : Number(existing.is_active);
  const category = body.category !== undefined ? String(body.category).slice(0, 40) : String(existing.category);
  const embedding = await generateLocalEmbedding(content);

  await dbRun(
    "UPDATE memories SET content = ?, category = ?, is_active = ?, embedding_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [content, category, isActive, JSON.stringify(embedding), existing.id, userId]
  );
  return c.json({ ok: true });
});

memoryRoutes.delete('/:id', async (c) => {
  const userId = c.get('authUser')!.id;
  const result = await dbRun('DELETE FROM memories WHERE id = ? AND user_id = ?', [c.req.param('id'), userId]);
  if (result.changes === 0) {
    return c.json({ error: 'Memory not found.', code: 'NOT_FOUND' }, 404);
  }
  return c.json({ ok: true });
});

export default memoryRoutes;
