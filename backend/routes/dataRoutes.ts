import { Hono } from 'hono';
import {
  analyzeDataset,
  loadTabularDataset,
  runIsolatedPythonAnalysis,
} from '../../services/data-analysis/index.ts';
import { dbFirst } from '../database/db.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { detectHardware } from '../services/hardwareService.ts';

const dataRoutes = new Hono<HonoAppEnv>();
dataRoutes.use('*', requireAuth);

dataRoutes.post('/analyze', async (c) => {
  const userId = c.get('authUser')!.id;
  const body = await readJsonBody<{
    fileId?: string;
    cleanEmpty?: boolean;
    filterColumn?: string;
    filterQuery?: string;
    sortBy?: string;
    sortDir?: string;
    groupBy?: string;
    valueColumn?: string;
  }>(c);
  const { fileId, cleanEmpty, filterColumn, filterQuery, sortBy, sortDir, groupBy, valueColumn } = body;

  const file = await dbFirst<{ id: string; original_name: string; storage_path: string }>(
    'SELECT id, original_name, storage_path FROM uploaded_files WHERE id = ? AND user_id = ?',
    [String(fileId || ''), userId]
  );

  if (!file) {
    return c.json({ error: 'Dataset file not found.', code: 'NOT_FOUND' }, 404);
  }

  try {
    const rows = await loadTabularDataset(file.storage_path, file.original_name);
    const analysis = analyzeDataset(rows, {
      cleanEmpty: Boolean(cleanEmpty),
      filterColumn: filterColumn ? String(filterColumn) : undefined,
      filterQuery: filterQuery ? String(filterQuery) : undefined,
      sortBy: sortBy ? String(sortBy) : undefined,
      sortDir: sortDir === 'desc' ? 'desc' : 'asc',
      groupBy: groupBy ? String(groupBy) : undefined,
      valueColumn: valueColumn ? String(valueColumn) : undefined,
    });

    return c.json({
      fileName: file.original_name,
      analysis,
    });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Unable to parse dataset file.',
        code: 'DATASET_PARSE_ERROR',
      },
      400
    );
  }
});

dataRoutes.post('/python-sandbox', async (c) => {
  const hw = await detectHardware();
  if (!hw.binaries.python3) {
    return c.json(
      {
        error: 'Python 3 runtime is not installed inside Cloudflare Workers isolate.',
        code: 'SERVICE_OFFLINE',
      },
      503
    );
  }

  const body = await readJsonBody<{ fileId?: string; script?: string }>(c);
  const { fileId, script } = body;
  if (!script || !String(script).trim()) {
    return c.json({ error: 'Python script is required.', code: 'VALIDATION_ERROR' }, 400);
  }

  let datasetRows: Array<Record<string, unknown>> = [];
  if (fileId) {
    const file = await dbFirst<{ original_name: string; storage_path: string }>(
      'SELECT original_name, storage_path FROM uploaded_files WHERE id = ? AND user_id = ?',
      [String(fileId), c.get('authUser')!.id]
    );
    if (!file) {
      return c.json({ error: 'Dataset file not found.', code: 'NOT_FOUND' }, 404);
    }
    datasetRows = await loadTabularDataset(file.storage_path, file.original_name);
  }

  try {
    const result = await runIsolatedPythonAnalysis({
      script: String(script).slice(0, 8000),
      datasetRows,
    });
    return c.json({ result });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Sandbox execution rejected.',
        code: 'SANDBOX_ERROR',
      },
      400
    );
  }
});

export default dataRoutes;
