import { Hono } from 'hono';
import { compareDocuments, processUploadedDocument } from '../../services/document-processing/index.ts';
import {
  buildGeneratedFilePreview,
  generateDownloadableFile,
  generateProjectBundle,
  isSupportedGenFormat,
  type SupportedGenFormat,
} from '../../services/file-generation/index.ts';
import { getConfig, STORAGE_PREFIXES } from '../config/env.ts';
import { dbAll, dbFirst, dbRun } from '../database/db.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { getStorageBucket } from '../runtime/context.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { resolveSafePath, sanitizeFilename } from '../security/auth.ts';

const fileRoutes = new Hono<HonoAppEnv>();
fileRoutes.use('*', requireAuth);

const ALLOWED_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.pdf', '.docx', '.xlsx', '.xls', '.csv', '.json',
  '.html', '.htm', '.css', '.js', '.ts', '.tsx', '.jsx', '.py', '.java', '.kt',
  '.c', '.cpp', '.h', '.hpp', '.php', '.sql', '.xml', '.yaml', '.yml',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.mp3', '.wav', '.ogg', '.m4a', '.webm',
  '.mp4', '.mov', '.mkv',
]);

function getLowerExtension(fileName: string): string {
  const clean = (fileName || '').toLowerCase().trim();
  const idx = clean.lastIndexOf('.');
  return idx >= 0 ? clean.slice(idx) : '';
}

fileRoutes.get('/', async (c) => {
  const rows = await dbAll<Record<string, unknown>>(
    `SELECT id, original_name, mime_type, size_bytes, metadata_json, project_id, conversation_id, created_at,
            substr(COALESCE(extracted_text, ''), 1, 300) as preview
     FROM uploaded_files
     WHERE user_id = ?
     ORDER BY created_at DESC
     LIMIT 150`,
    [c.get('authUser')!.id]
  );

  return c.json({
    files: rows.map((r) => ({
      id: String(r.id),
      originalName: String(r.original_name),
      mimeType: String(r.mime_type),
      sizeBytes: Number(r.size_bytes),
      metadata: JSON.parse(String(r.metadata_json || '{}')),
      projectId: r.project_id ? String(r.project_id) : null,
      conversationId: r.conversation_id ? String(r.conversation_id) : null,
      preview: String(r.preview || ''),
      createdAt: String(r.created_at),
    })),
  });
});

fileRoutes.post('/upload', async (c) => {
  let body: Record<string, string | File | (string | File)[]>;
  try {
    body = await c.req.parseBody({ all: true });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'File upload failed.', code: 'UPLOAD_ERROR' },
      400
    );
  }

  const collectFiles = (entry: string | File | (string | File)[] | undefined): File[] => {
    if (!entry) return [];
    const arr = Array.isArray(entry) ? entry : [entry];
    return arr.filter((v): v is File => typeof v === 'object' && v !== null && 'arrayBuffer' in v);
  };

  const uploaded = [...collectFiles(body.files), ...collectFiles(body.file)];
  if (uploaded.length === 0) {
    return c.json({ error: 'No files were attached.', code: 'INVALID_FILE' }, 400);
  }
  if (uploaded.length > 10) {
    return c.json({ error: 'Maximum 10 files may be uploaded at once.', code: 'UPLOAD_ERROR' }, 400);
  }

  const maxBytes = getConfig().maxUploadBytes;
  for (const file of uploaded) {
    const ext = getLowerExtension(file.name);
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return c.json(
        { error: `UNSUPPORTED_FILE: Extension "${ext || 'none'}" is not permitted.`, code: 'UPLOAD_ERROR' },
        400
      );
    }
    if (file.size > maxBytes) {
      return c.json({ error: `File too large: ${file.name} exceeds limit.`, code: 'FILE_TOO_LARGE' }, 400);
    }
  }

  const userId = c.get('authUser')!.id;
  const projectId = typeof body.projectId === 'string' && body.projectId ? body.projectId : null;
  const conversationId =
    typeof body.conversationId === 'string' && body.conversationId ? body.conversationId : null;

  const bucket = getStorageBucket();
  const results: Array<Record<string, unknown>> = [];

  for (const file of uploaded) {
    const fileId = crypto.randomUUID();
    const cleanName = sanitizeFilename(file.name);
    const storedName = `${fileId}_${cleanName}`;
    const storageKey = `${STORAGE_PREFIXES.uploads}${storedName}`;
    const bytes = new Uint8Array(await file.arrayBuffer());

    await bucket.put(storageKey, bytes, {
      httpMetadata: { contentType: file.type || 'application/octet-stream' },
    });

    const processed = await processUploadedDocument(bytes, file.name);

    await dbRun(
      `INSERT INTO uploaded_files (id, user_id, conversation_id, project_id, original_name, stored_name, storage_path, mime_type, size_bytes, extracted_text, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        fileId,
        userId,
        conversationId,
        projectId,
        cleanName,
        storedName,
        storageKey,
        file.type || 'application/octet-stream',
        bytes.byteLength,
        processed.extractedText,
        JSON.stringify(processed.metadata),
      ]
    );

    if (projectId) {
      const ownedProj = await dbFirst<{ id: string }>(
        'SELECT id FROM projects WHERE id = ? AND user_id = ?',
        [projectId, userId]
      );
      if (ownedProj) {
        await dbRun(
          'INSERT OR IGNORE INTO project_files (id, project_id, file_id) VALUES (?, ?, ?)',
          [crypto.randomUUID(), projectId, fileId]
        );
      }
    }

    results.push({
      id: fileId,
      originalName: cleanName,
      mimeType: file.type || 'application/octet-stream',
      sizeBytes: bytes.byteLength,
      metadata: processed.metadata,
      extractedPreview: processed.extractedText.slice(0, 600),
    });
  }

  return c.json({ files: results }, 201);
});

fileRoutes.get('/generated/list', async (c) => {
  const rows = await dbAll<Record<string, unknown>>(
    'SELECT * FROM generated_assets WHERE user_id = ? ORDER BY created_at DESC LIMIT 100',
    [c.get('authUser')!.id]
  );

  return c.json({
    assets: rows.map((r) => ({
      id: String(r.id),
      fileName: String(r.file_name),
      format: String(r.format),
      assetType: String(r.asset_type),
      mimeType: String(r.mime_type),
      sizeBytes: Number(r.size_bytes),
      downloadUrl: `/api/files/generated/${r.id}/download`,
      previewUrl: `/api/files/generated/${r.id}/preview`,
      status: 'generated',
      createdAt: String(r.created_at),
    })),
  });
});

fileRoutes.post('/generate', async (c) => {
  try {
    const body = await readJsonBody<{
      fileName?: string;
      format?: string;
      content?: string | Array<Record<string, unknown>>;
      conversationId?: string;
    }>(c);
    const { fileName, format, content, conversationId } = body;
    if (!fileName || !format || content === undefined) {
      return c.json(
        { error: 'fileName, format, and content are required.', code: 'VALIDATION_ERROR' },
        400
      );
    }

    const fmt = String(format).toLowerCase();
    if (!isSupportedGenFormat(fmt)) {
      return c.json(
        { error: `Unsupported file generation format: ${format}`, code: 'UNSUPPORTED_FORMAT' },
        400
      );
    }

    const asset = await generateDownloadableFile({
      userId: c.get('authUser')!.id,
      conversationId: conversationId ? String(conversationId) : null,
      fileName: String(fileName),
      format: fmt as SupportedGenFormat,
      content,
    });

    return c.json({ asset }, 201);
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'File generation failed.',
        code: 'GENERATION_ERROR',
      },
      400
    );
  }
});

fileRoutes.post('/generate-project', async (c) => {
  try {
    const body = await readJsonBody<{
      projectName?: string;
      files?: Array<{
        relativePath: string;
        content: string | Array<Record<string, unknown>>;
        format?: SupportedGenFormat;
      }>;
      conversationId?: string;
    }>(c);
    const { projectName, files, conversationId } = body;
    if (!projectName || !Array.isArray(files) || files.length === 0) {
      return c.json(
        { error: 'projectName and non-empty files array are required.', code: 'VALIDATION_ERROR' },
        400
      );
    }

    const bundle = await generateProjectBundle({
      userId: c.get('authUser')!.id,
      conversationId: conversationId ? String(conversationId) : null,
      projectName: String(projectName),
      files,
    });

    return c.json(bundle, 201);
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Project bundle generation failed.',
        code: 'GENERATION_ERROR',
      },
      400
    );
  }
});

fileRoutes.get('/generated/:id/preview', async (c) => {
  const row = await dbFirst<{
    id: string;
    file_name: string;
    format: string;
    mime_type: string;
    size_bytes: number;
    storage_path: string;
    created_at: string;
  }>('SELECT * FROM generated_assets WHERE id = ? AND user_id = ?', [
    c.req.param('id'),
    c.get('authUser')!.id,
  ]);

  if (!row) {
    return c.json({ error: 'Generated file not found.', code: 'NOT_FOUND' }, 404);
  }

  let safeKey: string;
  try {
    safeKey = resolveSafePath('', String(row.storage_path));
  } catch {
    return c.json({ error: 'Invalid storage path.', code: 'PERMISSION_DENIED' }, 403);
  }

  const bucket = getStorageBucket();
  const exists = await bucket.head(safeKey);
  if (!exists) {
    return c.json({ error: 'Generated file no longer exists in storage.', code: 'FILE_MISSING' }, 404);
  }

  try {
    const preview = await buildGeneratedFilePreview({ ...row, storage_path: safeKey });
    return c.json({ preview });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Unable to build file preview.',
        code: 'PREVIEW_ERROR',
      },
      500
    );
  }
});

fileRoutes.get('/generated/:id/download', async (c) => {
  const row = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM generated_assets WHERE id = ? AND user_id = ?',
    [c.req.param('id'), c.get('authUser')!.id]
  );

  if (!row) {
    return c.json({ error: 'Generated file not found.', code: 'NOT_FOUND' }, 404);
  }

  let safeKey: string;
  try {
    safeKey = resolveSafePath('', String(row.storage_path));
  } catch {
    return c.json({ error: 'Invalid storage path.', code: 'PERMISSION_DENIED' }, 403);
  }

  const bucket = getStorageBucket();
  const obj = await bucket.get(safeKey);
  if (!obj) {
    return c.json({ error: 'Generated file no longer exists in storage.', code: 'FILE_MISSING' }, 404);
  }

  const safeName = sanitizeFilename(String(row.file_name));
  const mime = String(row.mime_type);
  const inlinePdf = c.req.query('inline') === '1' && mime === 'application/pdf';

  return c.newResponse(obj.body as unknown as ReadableStream, 200, {
    'Content-Type': mime,
    'Content-Disposition': `${inlinePdf ? 'inline' : 'attachment'}; filename="${safeName}"`,
  });
});

fileRoutes.post('/compare', async (c) => {
  const userId = c.get('authUser')!.id;
  const { fileAId, fileBId } = await readJsonBody<{ fileAId?: string; fileBId?: string }>(c);
  const [fileA, fileB] = await Promise.all([
    dbFirst<{ original_name: string; extracted_text: string | null }>(
      'SELECT original_name, extracted_text FROM uploaded_files WHERE id = ? AND user_id = ?',
      [String(fileAId || ''), userId]
    ),
    dbFirst<{ original_name: string; extracted_text: string | null }>(
      'SELECT original_name, extracted_text FROM uploaded_files WHERE id = ? AND user_id = ?',
      [String(fileBId || ''), userId]
    ),
  ]);

  if (!fileA || !fileB) {
    return c.json({ error: 'One or both files were not found.', code: 'NOT_FOUND' }, 404);
  }

  const diff = compareDocuments(
    { name: fileA.original_name, text: fileA.extracted_text || '' },
    { name: fileB.original_name, text: fileB.extracted_text || '' }
  );
  return c.json({ comparison: diff });
});

fileRoutes.get('/:id', async (c) => {
  const row = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM uploaded_files WHERE id = ? AND user_id = ?',
    [c.req.param('id'), c.get('authUser')!.id]
  );
  if (!row) {
    return c.json({ error: 'File not found.', code: 'NOT_FOUND' }, 404);
  }
  return c.json({
    file: {
      id: String(row.id),
      originalName: String(row.original_name),
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      extractedText: String(row.extracted_text || ''),
      metadata: JSON.parse(String(row.metadata_json || '{}')),
      createdAt: String(row.created_at),
    },
  });
});

fileRoutes.delete('/:id', async (c) => {
  const fileId = c.req.param('id');
  const userId = c.get('authUser')!.id;
  const row = await dbFirst<{ storage_path: string }>(
    'SELECT storage_path FROM uploaded_files WHERE id = ? AND user_id = ?',
    [fileId, userId]
  );
  if (!row) {
    return c.json({ error: 'File not found.', code: 'NOT_FOUND' }, 404);
  }
  await dbRun('DELETE FROM uploaded_files WHERE id = ? AND user_id = ?', [fileId, userId]);
  try {
    const bucket = getStorageBucket();
    await bucket.delete(row.storage_path);
  } catch {
    // ignore D1 object deletion failure
  }
  return c.json({ ok: true });
});

export default fileRoutes;
