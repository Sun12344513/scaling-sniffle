import { Hono } from 'hono';
import {
  evaluateCalculation,
  evaluateDateCalculation,
  tryDateCalculation,
} from '../../services/calculator/index.ts';
import { extractTextWithOcr } from '../../services/ocr/index.ts';
import { dbFirst } from '../database/db.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { listToolsWithAvailability, validateToolInvocation } from '../services/toolManager.ts';

const toolsRoutes = new Hono<HonoAppEnv>();
toolsRoutes.use('*', requireAuth);

toolsRoutes.get('/', async (c) => {
  const tools = await listToolsWithAvailability();
  const isAdmin = c.get('authUser')?.role === 'admin';

  return c.json({
    tools: tools.map((t) => ({
      id: t.id,
      name: t.name,
      displayName: t.displayName,
      description: isAdmin ? t.adminDescription : t.userDescription,
      runtimeStatus: t.runtimeStatus,
      installStatus: t.installStatus,
      permission: t.permission,
      inputSchema: t.inputSchema,
      outputSchema: t.outputSchema,
      canAdminInstall: isAdmin ? t.canAdminInstall : false,
      ...(isAdmin
        ? {
            installationSource: t.installationSource,
            errorMessage: t.errorMessage,
            lastHealthCheck: t.lastHealthCheck,
          }
        : {}),
    })),
  });
});

toolsRoutes.post('/calculate', async (c) => {
  const perm = await validateToolInvocation({
    toolName: 'calculator',
    userRole: c.get('authUser')!.role,
  });
  if (!perm.allowed) {
    return c.json({ error: perm.reason || 'Calculator unavailable.', code: 'TOOL_UNAVAILABLE' }, 403);
  }

  const body = await readJsonBody<{ expression?: string }>(c);
  const expression = String(body.expression || '').trim();
  if (!expression) {
    return c.json({ error: 'Mathematical expression is required.', code: 'VALIDATION_ERROR' }, 400);
  }

  try {
    const dateRes = tryDateCalculation(expression);
    const result = dateRes || evaluateCalculation(expression);
    return c.json({ result });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Invalid mathematical expression.',
        code: 'CALCULATION_ERROR',
      },
      400
    );
  }
});

toolsRoutes.post('/date-calculate', async (c) => {
  const perm = await validateToolInvocation({
    toolName: 'date_calculator',
    userRole: c.get('authUser')!.role,
  });
  if (!perm.allowed) {
    return c.json({ error: perm.reason || 'Date calculator unavailable.', code: 'TOOL_UNAVAILABLE' }, 403);
  }

  const body = await readJsonBody<{ expression?: string }>(c);
  const expression = String(body.expression || '').trim();
  if (!expression) {
    return c.json({ error: 'Date expression is required.', code: 'VALIDATION_ERROR' }, 400);
  }

  try {
    const result = evaluateDateCalculation(expression);
    return c.json({ result });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Invalid date expression.',
        code: 'DATE_CALCULATION_ERROR',
      },
      400
    );
  }
});

toolsRoutes.post('/ocr', async (c) => {
  const perm = await validateToolInvocation({
    toolName: 'ocr',
    userRole: c.get('authUser')!.role,
  });
  if (!perm.allowed) {
    return c.json({ error: perm.reason || 'OCR engine unavailable.', code: 'TOOL_UNAVAILABLE' }, 503);
  }

  const body = await readJsonBody<{ fileId?: string; language?: string }>(c);
  const fileId = String(body.fileId || '').trim();
  const language = body.language ? String(body.language) : 'eng';
  if (!fileId) {
    return c.json({ error: 'fileId is required.', code: 'VALIDATION_ERROR' }, 400);
  }

  const file = await dbFirst<{ id: string; original_name: string; storage_path: string }>(
    'SELECT id, original_name, storage_path FROM uploaded_files WHERE id = ? AND user_id = ?',
    [fileId, c.get('authUser')!.id]
  );

  if (!file) {
    return c.json({ error: 'Image file not found.', code: 'NOT_FOUND' }, 404);
  }

  try {
    const result = await extractTextWithOcr(file.original_name, language);
    return c.json({ fileName: file.original_name, result });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'OCR extraction failed.',
        code: 'OCR_ERROR',
      },
      400
    );
  }
});

export default toolsRoutes;
