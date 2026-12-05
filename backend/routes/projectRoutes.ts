import { Hono } from 'hono';
import { dbAll, dbFirst, dbRun } from '../database/db.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';

const projectRoutes = new Hono<HonoAppEnv>();
projectRoutes.use('*', requireAuth);

projectRoutes.get('/', async (c) => {
  const userId = c.get('authUser')!.id;
  const rows = await dbAll<Record<string, unknown>>(
    `SELECT p.*,
      (SELECT COUNT(*) FROM project_files pf WHERE pf.project_id = p.id) as file_count,
      (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id) as conversation_count
     FROM projects p
     WHERE p.user_id = ?
     ORDER BY p.updated_at DESC`,
    [userId]
  );

  return c.json({
    projects: rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description || ''),
      instructions: String(r.instructions || ''),
      fileCount: Number(r.file_count || 0),
      conversationCount: Number(r.conversation_count || 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    })),
  });
});

projectRoutes.post('/', async (c) => {
  const userId = c.get('authUser')!.id;
  const { name, description, instructions } = await readJsonBody<{
    name?: string;
    description?: string;
    instructions?: string;
  }>(c);
  const cleanName = String(name || '').trim().slice(0, 120);
  if (!cleanName) {
    return c.json({ error: 'Project name is required.', code: 'VALIDATION_ERROR' }, 400);
  }

  const id = crypto.randomUUID();
  await dbRun(
    `INSERT INTO projects (id, user_id, name, description, instructions)
     VALUES (?, ?, ?, ?, ?)`,
    [id, userId, cleanName, String(description || '').slice(0, 500), String(instructions || '').slice(0, 8000)]
  );

  return c.json(
    {
      project: {
        id,
        name: cleanName,
        description: String(description || ''),
        instructions: String(instructions || ''),
        fileCount: 0,
        conversationCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    },
    201
  );
});

projectRoutes.get('/:id', async (c) => {
  const userId = c.get('authUser')!.id;
  const project = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM projects WHERE id = ? AND user_id = ?',
    [c.req.param('id'), userId]
  );
  if (!project) {
    return c.json({ error: 'Project not found.', code: 'NOT_FOUND' }, 404);
  }

  const [files, conversations] = await Promise.all([
    dbAll(
      `SELECT uf.id, uf.original_name, uf.mime_type, uf.size_bytes, uf.created_at,
              substr(COALESCE(uf.extracted_text, ''), 1, 240) as preview
       FROM project_files pf
       JOIN uploaded_files uf ON uf.id = pf.file_id
       WHERE pf.project_id = ? AND uf.user_id = ?
       ORDER BY pf.added_at DESC`,
      [project.id, userId]
    ),
    dbAll(
      'SELECT id, title, updated_at FROM conversations WHERE project_id = ? AND user_id = ? ORDER BY updated_at DESC',
      [project.id, userId]
    ),
  ]);

  return c.json({
    project: {
      id: String(project.id),
      name: String(project.name),
      description: String(project.description || ''),
      instructions: String(project.instructions || ''),
      createdAt: String(project.created_at),
      updatedAt: String(project.updated_at),
    },
    files,
    conversations,
  });
});

projectRoutes.patch('/:id', async (c) => {
  const userId = c.get('authUser')!.id;
  const existing = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM projects WHERE id = ? AND user_id = ?',
    [c.req.param('id'), userId]
  );
  if (!existing) {
    return c.json({ error: 'Project not found.', code: 'NOT_FOUND' }, 404);
  }

  const body = await readJsonBody<{ name?: string; description?: string; instructions?: string }>(c);
  const name = body.name !== undefined ? String(body.name).trim().slice(0, 120) : String(existing.name);
  const description =
    body.description !== undefined ? String(body.description).slice(0, 500) : String(existing.description);
  const instructions =
    body.instructions !== undefined ? String(body.instructions).slice(0, 8000) : String(existing.instructions);

  await dbRun(
    "UPDATE projects SET name = ?, description = ?, instructions = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [name || String(existing.name), description, instructions, existing.id, userId]
  );

  return c.json({ ok: true });
});

projectRoutes.post('/:id/files', async (c) => {
  const userId = c.get('authUser')!.id;
  const projectId = c.req.param('id');
  const { fileId } = await readJsonBody<{ fileId?: string }>(c);
  const [project, file] = await Promise.all([
    dbFirst('SELECT id FROM projects WHERE id = ? AND user_id = ?', [projectId, userId]),
    dbFirst('SELECT id FROM uploaded_files WHERE id = ? AND user_id = ?', [String(fileId), userId]),
  ]);
  if (!project || !file) {
    return c.json({ error: 'Project or file not found.', code: 'NOT_FOUND' }, 404);
  }

  await dbRun('INSERT OR IGNORE INTO project_files (id, project_id, file_id) VALUES (?, ?, ?)', [
    crypto.randomUUID(),
    projectId,
    String(fileId),
  ]);
  return c.json({ ok: true }, 201);
});

projectRoutes.delete('/:id', async (c) => {
  const userId = c.get('authUser')!.id;
  const result = await dbRun('DELETE FROM projects WHERE id = ? AND user_id = ?', [c.req.param('id'), userId]);
  if (result.changes === 0) {
    return c.json({ error: 'Project not found.', code: 'NOT_FOUND' }, 404);
  }
  return c.json({ ok: true });
});

export default projectRoutes;
