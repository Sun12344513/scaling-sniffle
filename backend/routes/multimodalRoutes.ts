import { Hono } from 'hono';
import {
  enqueueImageGenerationJob,
  getImageGenerationCapabilities,
} from '../../services/image-generation/index.ts';
import { extractTextWithOcr } from '../../services/ocr/index.ts';
import { transcribeAudioLocally } from '../../services/speech-recognition/index.ts';
import { synthesizeSpeechLocally } from '../../services/speech-synthesis/index.ts';
import {
  enqueueVideoGenerationJob,
  getVideoGenerationCapabilities,
} from '../../services/video-generation/index.ts';
import { inspectAndExtractVideo } from '../../services/video-understanding/index.ts';
import { analyzeImageLocally } from '../../services/vision-engine/index.ts';
import { STORAGE_PREFIXES } from '../config/env.ts';
import { dbAll, dbFirst } from '../database/db.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { getStorageBucket } from '../runtime/context.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { resolveSafePath, sanitizeFilename } from '../security/auth.ts';
import { isVersionUnlocked } from '../services/capabilityService.ts';
import { cancelJob, enqueueBackgroundJob, getJob, listUserJobs } from '../services/jobService.ts';

const multimodalRoutes = new Hono<HonoAppEnv>();
multimodalRoutes.use('*', requireAuth);

multimodalRoutes.get('/capabilities', async (c) => {
  const [image, video] = await Promise.all([
    getImageGenerationCapabilities(),
    getVideoGenerationCapabilities(),
  ]);
  return c.json({ image, video });
});

multimodalRoutes.get('/assets', async (c) => {
  const rows = await dbAll<Record<string, unknown>>(
    `SELECT id, asset_type, file_name, format, mime_type, size_bytes, metadata_json, created_at
     FROM generated_assets
     WHERE user_id = ? AND asset_type IN ('image', 'video', 'audio')
     ORDER BY created_at DESC
     LIMIT 60`,
    [c.get('authUser')!.id]
  );

  return c.json({
    assets: rows.map((r) => ({
      id: String(r.id),
      assetType: String(r.asset_type),
      fileName: String(r.file_name),
      format: String(r.format),
      mimeType: String(r.mime_type),
      sizeBytes: Number(r.size_bytes),
      downloadUrl: `/api/multimodal/assets/${r.id}/download`,
      metadata: JSON.parse(String(r.metadata_json || '{}')),
      createdAt: String(r.created_at),
    })),
  });
});

multimodalRoutes.get('/assets/:id/download', async (c) => {
  const row = await dbFirst<Record<string, unknown>>(
    'SELECT * FROM generated_assets WHERE id = ? AND user_id = ?',
    [c.req.param('id'), c.get('authUser')!.id]
  );

  if (!row) {
    return c.json({ error: 'Generated media asset not found.', code: 'NOT_FOUND' }, 404);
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
    return c.json({ error: 'Media asset no longer exists in storage.', code: 'FILE_MISSING' }, 404);
  }

  return c.newResponse(obj.body as unknown as ReadableStream, 200, {
    'Content-Type': String(row.mime_type),
    'Content-Disposition': `inline; filename="${sanitizeFilename(String(row.file_name))}"`,
  });
});

multimodalRoutes.post('/vision/analyze', async (c) => {
  const { fileId, question, modelId } = await readJsonBody<{
    fileId?: string;
    question?: string;
    modelId?: string;
  }>(c);
  const file = await dbFirst<{ id: string; original_name: string; storage_path: string }>(
    'SELECT id, original_name, storage_path FROM uploaded_files WHERE id = ? AND user_id = ?',
    [String(fileId || ''), c.get('authUser')!.id]
  );

  if (!file) {
    return c.json({ error: 'Image file not found.', code: 'NOT_FOUND' }, 404);
  }

  try {
    const result = await analyzeImageLocally({
      imagePath: file.storage_path,
      prompt: String(question || 'Describe this image and extract any visible text.'),
      modelId: modelId ? String(modelId) : undefined,
    });
    return c.json({ result });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Vision model unavailable.',
        code: 'MODEL_NOT_INSTALLED',
      },
      503
    );
  }
});

multimodalRoutes.post('/ocr', async (c) => {
  const { fileId, language } = await readJsonBody<{ fileId?: string; language?: string }>(c);
  const file = await dbFirst<{ id: string; original_name: string; storage_path: string }>(
    'SELECT id, original_name, storage_path FROM uploaded_files WHERE id = ? AND user_id = ?',
    [String(fileId || ''), c.get('authUser')!.id]
  );

  if (!file) {
    return c.json({ error: 'Image file not found.', code: 'NOT_FOUND' }, 404);
  }

  try {
    const result = await extractTextWithOcr(file.original_name, language ? String(language) : 'eng');
    return c.json({ fileName: file.original_name, result });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'OCR engine unavailable.',
        code: 'OCR_UNAVAILABLE',
      },
      503
    );
  }
});

multimodalRoutes.post('/video/analyze', async (c) => {
  const { fileId, maxFrames, question } = await readJsonBody<{
    fileId?: string;
    maxFrames?: number;
    question?: string;
  }>(c);
  const userId = c.get('authUser')!.id;
  const file = await dbFirst<{ id: string; original_name: string; storage_path: string }>(
    'SELECT id, original_name, storage_path FROM uploaded_files WHERE id = ? AND user_id = ?',
    [String(fileId || ''), userId]
  );

  if (!file) {
    return c.json({ error: 'Video file not found.', code: 'NOT_FOUND' }, 404);
  }

  const job = await enqueueBackgroundJob(
    userId,
    'video_understanding',
    { fileId: file.id, fileName: file.original_name },
    async ({ setProgress }) => {
      await setProgress(25);
      const analysis = await inspectAndExtractVideo({
        videoPath: file.storage_path,
        videoId: file.id,
        maxFrames: Number(maxFrames || 4),
        question: question ? String(question) : undefined,
      });
      await setProgress(100);
      return analysis as unknown as Record<string, unknown>;
    }
  );

  return c.json({ job }, 202);
});

multimodalRoutes.get('/video/frame', async (c) => {
  const rel = String(c.req.query('path') || '');
  let safeKey: string;
  try {
    safeKey = resolveSafePath(STORAGE_PREFIXES.uploads, rel);
  } catch {
    return c.json({ error: 'Invalid frame path.', code: 'PERMISSION_DENIED' }, 403);
  }

  const bucket = getStorageBucket();
  const obj = await bucket.get(safeKey);
  if (!obj) {
    return c.json({ error: 'Video frame object not found.', code: 'FRAME_MISSING' }, 404);
  }

  return c.newResponse(obj.body as unknown as ReadableStream, 200, {
    'Content-Type': obj.httpMetadata?.contentType || 'image/jpeg',
  });
});

multimodalRoutes.post('/image/generate', async (c) => {
  if (!(await isVersionUnlocked('moonpro_plus'))) {
    return c.json(
      {
        error: 'Local image generation belongs to MoonPro+, which is currently locked by Moon Studio.',
        code: 'VERSION_LOCKED',
      },
      403
    );
  }

  const report = await getImageGenerationCapabilities();
  if (!report.available) {
    return c.json(
      {
        error: report.reason,
        code: report.status.toUpperCase(),
        capabilities: report,
      },
      503
    );
  }

  const body = await readJsonBody<Record<string, unknown>>(c);
  const job = await enqueueImageGenerationJob(
    c.get('authUser')!.id,
    body as unknown as Parameters<typeof enqueueImageGenerationJob>[1]
  );
  return c.json({ job }, 202);
});

multimodalRoutes.post('/video/generate', async (c) => {
  if (!(await isVersionUnlocked('moonpro_plusplus'))) {
    return c.json(
      {
        error: 'Local video generation belongs to MoonPro++, which is currently locked by Moon Studio.',
        code: 'VERSION_LOCKED',
      },
      403
    );
  }

  const report = await getVideoGenerationCapabilities();
  if (!report.available) {
    return c.json(
      {
        error: report.reason,
        code: report.status.toUpperCase(),
        capabilities: report,
      },
      503
    );
  }

  const body = await readJsonBody<Record<string, unknown>>(c);
  const job = await enqueueVideoGenerationJob(
    c.get('authUser')!.id,
    body as unknown as Parameters<typeof enqueueVideoGenerationJob>[1]
  );
  return c.json({ job }, 202);
});

multimodalRoutes.post('/audio/transcribe', async (c) => {
  const { fileId, language } = await readJsonBody<{ fileId?: string; language?: string }>(c);
  const file = await dbFirst<{ storage_path: string }>(
    'SELECT storage_path FROM uploaded_files WHERE id = ? AND user_id = ?',
    [String(fileId || ''), c.get('authUser')!.id]
  );

  if (!file) {
    return c.json({ error: 'Audio file not found.', code: 'NOT_FOUND' }, 404);
  }

  try {
    const result = await transcribeAudioLocally(file.storage_path, language ? String(language) : undefined);
    return c.json({ result });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Speech recognition unavailable.',
        code: 'MODEL_NOT_INSTALLED',
      },
      503
    );
  }
});

multimodalRoutes.post('/audio/synthesize', async (c) => {
  const body = await readJsonBody<{ text?: string; voice?: string }>(c);
  try {
    const result = await synthesizeSpeechLocally(
      String(body.text || ''),
      body.voice ? String(body.voice) : undefined,
      c.get('authUser')!.id
    );
    return c.json({ result });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Speech synthesis unavailable.',
        code: 'MODEL_NOT_INSTALLED',
      },
      503
    );
  }
});

multimodalRoutes.get('/jobs', async (c) => {
  const jobs = await listUserJobs(c.get('authUser')!.id);
  return c.json({ jobs });
});

multimodalRoutes.get('/jobs/:id', async (c) => {
  const job = await getJob(c.req.param('id'), c.get('authUser')!.id);
  if (!job) {
    return c.json({ error: 'Job not found.', code: 'NOT_FOUND' }, 404);
  }
  return c.json({ job });
});

multimodalRoutes.post('/jobs/:id/cancel', async (c) => {
  const ok = await cancelJob(c.req.param('id'), c.get('authUser')!.id);
  if (!ok) {
    return c.json({ error: 'Job cannot be cancelled.', code: 'INVALID_STATE' }, 400);
  }
  return c.json({ ok: true });
});

export default multimodalRoutes;
