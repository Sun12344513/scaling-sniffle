import { Hono } from 'hono';
import { processUploadedDocument } from '../../services/document-processing/index.ts';
import { generateImageLocally } from '../../services/image-generation/index.ts';
import { transcribeAudioLocally } from '../../services/speech-recognition/index.ts';
import { synthesizeSpeechLocally } from '../../services/speech-synthesis/index.ts';
import { InferenceUnavailableError, streamLocalChat } from '../../services/text-engine/index.ts';
import { generateVideoLocally } from '../../services/video-generation/index.ts';
import { STORAGE_PREFIXES } from '../config/env.ts';
import { dbAll, dbFirst, dbRun } from '../database/db.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { getStorageBucket } from '../runtime/context.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { sanitizeFilename } from '../security/auth.ts';
import { createRateLimiter } from '../security/rateLimit.ts';
import {
  DEFAULT_AI_VERSION_ID,
  looksLikeAiVersionIdentifier,
  validateSelectableAiVersion,
} from '../services/aiVersionRegistry.ts';
import { getCapabilitySnapshot, isVersionUnlocked } from '../services/capabilityService.ts';
import { getJob } from '../services/jobService.ts';
import { listModels } from '../services/modelManager.ts';
import { listToolsWithAvailability } from '../services/toolManager.ts';

const apiV1Routes = new Hono<HonoAppEnv>();
const apiLimiter = createRateLimiter({ windowMs: 60_000, max: 60, name: 'api_v1' });
const textEncoder = new TextEncoder();

function decodeBase64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/^data:[^;]+;base64,/, '').trim();
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

apiV1Routes.get('/health', (c) => {
  return c.json({
    service: 'MoonPro',
    vendor: 'Moon Studio',
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

apiV1Routes.get('/capabilities', async (c) => {
  const snapshot = await getCapabilitySnapshot();
  return c.json(snapshot);
});

apiV1Routes.get('/models', requireAuth, async (c) => {
  const models = await listModels();
  return c.json({ models });
});

apiV1Routes.get('/tools', requireAuth, async (c) => {
  const tools = await listToolsWithAvailability();
  return c.json({ tools });
});

apiV1Routes.post('/chat', requireAuth, apiLimiter, async (c) => {
  const body = await readJsonBody<{
    message?: string;
    modelId?: string;
    aiVersion?: string;
    stream?: boolean;
    conversationId?: string;
    versionTier?: string;
  }>(c);
  const { message, modelId, aiVersion, stream = false, conversationId, versionTier = 'moonpro' } = body;

  if (!(await isVersionUnlocked(String(versionTier)))) {
    return c.json({ error: `Version ${versionTier} is locked.`, code: 'VERSION_LOCKED' }, 403);
  }

  const rawRequestedVersion =
    aiVersion !== undefined && aiVersion !== null && String(aiVersion).trim() !== ''
      ? String(aiVersion)
      : looksLikeAiVersionIdentifier(modelId)
        ? String(modelId)
        : null;

  if (rawRequestedVersion) {
    const check = validateSelectableAiVersion(rawRequestedVersion);
    if (!check.valid) {
      return c.json({ error: check.error, code: check.code || 'MODEL_VERSION_UNAVAILABLE' }, 403);
    }
  }
  const effectiveAiVersion = rawRequestedVersion
    ? validateSelectableAiVersion(rawRequestedVersion).entry.id
    : DEFAULT_AI_VERSION_ID;
  const effectiveModelId = modelId && !looksLikeAiVersionIdentifier(String(modelId)) ? String(modelId) : null;

  if (!message || !String(message).trim()) {
    return c.json({ error: 'message is required.', code: 'VALIDATION_ERROR' }, 400);
  }

  const userId = c.get('authUser')!.id;
  const convId = conversationId ? String(conversationId) : crypto.randomUUID();
  if (!conversationId) {
    await dbRun(
      'INSERT INTO conversations (id, user_id, title, version_tier, model_id, ai_version) VALUES (?, ?, ?, ?, ?, ?)',
      [convId, userId, String(message).slice(0, 60), 'moonpro', effectiveModelId, effectiveAiVersion]
    );
  }

  if (stream) {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    let writeQueue: Promise<void> = Promise.resolve();
    const enqueueLine = (payload: Record<string, unknown>) => {
      const encoded = textEncoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
      writeQueue = writeQueue.then(() => writer.write(encoded)).catch(() => {});
    };

    void (async () => {
      try {
        const result = await streamLocalChat({
          messages: [{ role: 'user', content: String(message) }],
          modelId: effectiveModelId,
          aiVersion: effectiveAiVersion,
          onToken: (token) => {
            enqueueLine({ token });
          },
        });
        enqueueLine({ done: true, conversationId: convId, modelId: result.modelId, aiVersion: effectiveAiVersion });
      } catch (err) {
        const code = err instanceof InferenceUnavailableError ? err.code : 'INFERENCE_ERROR';
        enqueueLine({ error: err instanceof Error ? err.message : 'Inference error', code });
      } finally {
        await writeQueue;
        await writer.close().catch(() => {});
      }
    })();

    return c.newResponse(readable, 200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
  }

  try {
    const result = await streamLocalChat({
      messages: [{ role: 'user', content: String(message) }],
      modelId: effectiveModelId,
      aiVersion: effectiveAiVersion,
      onToken: () => {},
    });
    return c.json({
      conversationId: convId,
      modelId: result.modelId,
      aiVersion: effectiveAiVersion,
      provider: result.provider,
      content: result.content,
      tokensEstimate: result.tokensEstimate,
    });
  } catch (err) {
    const isUnavailable = err instanceof InferenceUnavailableError;
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Inference error.',
        code: isUnavailable ? err.code : 'MODEL_UNAVAILABLE',
        remediation: isUnavailable ? err.remediation : undefined,
      },
      503
    );
  }
});

apiV1Routes.get('/conversations', requireAuth, apiLimiter, async (c) => {
  const rows = await dbAll(
    'SELECT id, title, project_id, version_tier, model_id, created_at, updated_at FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 100',
    [c.get('authUser')!.id]
  );
  return c.json({ conversations: rows });
});

apiV1Routes.post('/conversations', requireAuth, apiLimiter, async (c) => {
  const body = await readJsonBody<{ title?: string }>(c);
  const id = crypto.randomUUID();
  const title = String(body.title || 'API Conversation').slice(0, 120);
  await dbRun(
    'INSERT INTO conversations (id, user_id, title, version_tier) VALUES (?, ?, ?, ?)',
    [id, c.get('authUser')!.id, title, 'moonpro']
  );
  return c.json({ id, title }, 201);
});

apiV1Routes.get('/conversations/:id', requireAuth, apiLimiter, async (c) => {
  const convId = c.req.param('id');
  const conv = await dbFirst('SELECT * FROM conversations WHERE id = ? AND user_id = ?', [
    convId,
    c.get('authUser')!.id,
  ]);
  if (!conv) {
    return c.json({ error: 'Conversation not found.', code: 'NOT_FOUND' }, 404);
  }
  const messages = await dbAll(
    'SELECT id, role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at ASC',
    [convId]
  );
  return c.json({ conversation: conv, messages });
});

apiV1Routes.delete('/conversations/:id', requireAuth, apiLimiter, async (c) => {
  const result = await dbRun('DELETE FROM conversations WHERE id = ? AND user_id = ?', [
    c.req.param('id'),
    c.get('authUser')!.id,
  ]);
  if (result.changes === 0) {
    return c.json({ error: 'Conversation not found.', code: 'NOT_FOUND' }, 404);
  }
  return c.json({ ok: true });
});

apiV1Routes.post('/files/upload', requireAuth, apiLimiter, async (c) => {
  const body = await readJsonBody<{
    fileName?: string;
    contentBase64?: string;
    textContent?: string;
  }>(c);
  const { fileName, contentBase64, textContent } = body;
  if (!fileName || (!contentBase64 && textContent === undefined)) {
    return c.json(
      { error: 'fileName and either contentBase64 or textContent are required.', code: 'VALIDATION_ERROR' },
      400
    );
  }

  const cleanName = sanitizeFilename(String(fileName));
  const id = crypto.randomUUID();
  const storedName = `${id}_${cleanName}`;
  const storageKey = `${STORAGE_PREFIXES.uploads}${storedName}`;
  const bytes = contentBase64
    ? decodeBase64ToBytes(String(contentBase64))
    : textEncoder.encode(String(textContent));

  const bucket = getStorageBucket();
  await bucket.put(storageKey, bytes, {
    httpMetadata: { contentType: 'application/octet-stream' },
  });

  const processed = await processUploadedDocument(bytes, cleanName);

  await dbRun(
    `INSERT INTO uploaded_files (id, user_id, original_name, stored_name, storage_path, mime_type, size_bytes, extracted_text, metadata_json)
     VALUES (?, ?, ?, ?, ?, 'application/octet-stream', ?, ?, ?)`,
    [
      id,
      c.get('authUser')!.id,
      cleanName,
      storedName,
      storageKey,
      bytes.byteLength,
      processed.extractedText,
      JSON.stringify(processed.metadata),
    ]
  );

  return c.json({ id, fileName: cleanName, sizeBytes: bytes.byteLength, metadata: processed.metadata }, 201);
});

apiV1Routes.get('/files/:id', requireAuth, apiLimiter, async (c) => {
  const row = await dbFirst(
    'SELECT id, original_name, size_bytes, extracted_text, metadata_json, created_at FROM uploaded_files WHERE id = ? AND user_id = ?',
    [c.req.param('id'), c.get('authUser')!.id]
  );
  if (!row) {
    return c.json({ error: 'File not found.', code: 'NOT_FOUND' }, 404);
  }
  return c.json({ file: row });
});

apiV1Routes.get('/projects', requireAuth, apiLimiter, async (c) => {
  const projects = await dbAll(
    'SELECT id, name, description, created_at, updated_at FROM projects WHERE user_id = ?',
    [c.get('authUser')!.id]
  );
  return c.json({ projects });
});

apiV1Routes.post('/projects', requireAuth, apiLimiter, async (c) => {
  const body = await readJsonBody<{
    name?: string;
    description?: string;
    instructions?: string;
  }>(c);
  const name = String(body.name || '').trim().slice(0, 120);
  if (!name) {
    return c.json({ error: 'name is required.', code: 'VALIDATION_ERROR' }, 400);
  }
  const id = crypto.randomUUID();
  await dbRun(
    'INSERT INTO projects (id, user_id, name, description, instructions) VALUES (?, ?, ?, ?, ?)',
    [id, c.get('authUser')!.id, name, String(body.description || ''), String(body.instructions || '')]
  );
  return c.json({ id, name }, 201);
});

apiV1Routes.post('/images/generate', requireAuth, apiLimiter, async (c) => {
  try {
    const body = await readJsonBody<Record<string, unknown>>(c);
    const assets = await generateImageLocally(
      body as unknown as Parameters<typeof generateImageLocally>[0],
      c.get('authUser')!.id
    );
    return c.json({ assets }, 201);
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Image generation unavailable.', code: 'SERVICE_UNAVAILABLE' },
      503
    );
  }
});

apiV1Routes.post('/videos/generate', requireAuth, apiLimiter, async (c) => {
  try {
    const body = await readJsonBody<Record<string, unknown>>(c);
    await generateVideoLocally(body as unknown as Parameters<typeof generateVideoLocally>[0]);
    return c.json({ ok: true });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Video generation unavailable.', code: 'SERVICE_UNAVAILABLE' },
      503
    );
  }
});

apiV1Routes.post('/audio/transcribe', requireAuth, apiLimiter, async (c) => {
  try {
    await transcribeAudioLocally('');
    return c.json({ ok: true });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Speech recognition unavailable.', code: 'SERVICE_UNAVAILABLE' },
      503
    );
  }
});

apiV1Routes.post('/audio/synthesize', requireAuth, apiLimiter, async (c) => {
  try {
    const body = await readJsonBody<{ text?: string }>(c);
    await synthesizeSpeechLocally(String(body.text || ''));
    return c.json({ ok: true });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Speech synthesis unavailable.', code: 'SERVICE_UNAVAILABLE' },
      503
    );
  }
});

apiV1Routes.get('/jobs/:id', requireAuth, apiLimiter, async (c) => {
  const job = await getJob(c.req.param('id'), c.get('authUser')!.id);
  if (!job) {
    return c.json({ error: 'Job not found.', code: 'NOT_FOUND' }, 404);
  }
  return c.json({ job });
});

export default apiV1Routes;
