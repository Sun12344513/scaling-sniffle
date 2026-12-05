import { Hono } from 'hono';
import { scoreTextSimilarity } from '../../services/embedding-engine/index.ts';
import {
  type AiMode,
  InferenceUnavailableError,
  streamLocalChat,
} from '../../services/text-engine/index.ts';
import { orchestrateChatTools } from '../../services/text-engine/toolOrchestrator.ts';
import { dbAll, dbBatch, dbFirst, dbRun } from '../database/db.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { createRateLimiter } from '../security/rateLimit.ts';
import {
  DEFAULT_AI_VERSION_ID,
  looksLikeAiVersionIdentifier,
  validateSelectableAiVersion,
} from '../services/aiVersionRegistry.ts';
import { isVersionUnlocked } from '../services/capabilityService.ts';
import { writeLog } from '../services/logger.ts';

const chatRoutes = new Hono<HonoAppEnv>();
chatRoutes.use('*', requireAuth);
const chatLimiter = createRateLimiter({ windowMs: 60_000, max: 60, name: 'chat' });

chatRoutes.post('/stream', chatLimiter, async (c) => {
  const user = c.get('authUser')!;
  const userId = user.id;
  const userRole = user.role;

  const body = await readJsonBody<{
    conversationId?: string;
    message?: string;
    modelId?: string;
    aiVersion?: string;
    aiMode?: string;
    versionTier?: string;
    attachmentIds?: unknown[];
    regenerateFromMessageId?: string;
    continueLast?: boolean;
    temperature?: number;
    maxTokens?: number;
  }>(c);

  const {
    conversationId,
    message,
    modelId,
    aiVersion,
    aiMode,
    versionTier = 'moonpro',
    attachmentIds = [],
    regenerateFromMessageId,
    continueLast,
    temperature,
    maxTokens,
  } = body;

  // Backend enforcement of product version lock
  if (!(await isVersionUnlocked(String(versionTier)))) {
    return c.json(
      {
        error: `Version "${versionTier}" is currently locked by Moon Studio.`,
        code: 'VERSION_LOCKED',
      },
      403
    );
  }

  // Backend enforcement of selectable AI version
  const rawRequestedVersion =
    aiVersion !== undefined && aiVersion !== null && String(aiVersion).trim() !== ''
      ? String(aiVersion)
      : looksLikeAiVersionIdentifier(modelId)
        ? String(modelId)
        : null;

  if (rawRequestedVersion) {
    const versionCheck = validateSelectableAiVersion(rawRequestedVersion);
    if (!versionCheck.valid) {
      return c.json(
        {
          error: versionCheck.error,
          code: versionCheck.code || 'MODEL_VERSION_UNAVAILABLE',
        },
        403
      );
    }
  }

  const normalizedUnderlyingModelId =
    modelId && !looksLikeAiVersionIdentifier(String(modelId)) ? String(modelId) : null;

  const userSettingsRow = await dbFirst<{
    memory_enabled: number;
    ai_mode?: string;
    ai_version?: string;
  }>('SELECT memory_enabled, ai_mode, ai_version FROM user_settings WHERE user_id = ?', [userId]);

  const requestedAiMode: AiMode | null =
    aiMode === 'thinking' || aiMode === 'fast' ? aiMode : null;
  const requestedAiVersion = rawRequestedVersion
    ? validateSelectableAiVersion(rawRequestedVersion).entry.id
    : null;

  let convId = conversationId ? String(conversationId) : null;
  if (convId) {
    const conv = await dbFirst<Record<string, unknown>>(
      'SELECT * FROM conversations WHERE id = ? AND user_id = ?',
      [convId, userId]
    );
    if (!conv) {
      return c.json({ error: 'Conversation not found.', code: 'NOT_FOUND' }, 404);
    }
  } else {
    convId = crypto.randomUUID();
    const initialTitle = String(message || 'New Conversation').trim().slice(0, 60) || 'New Conversation';
    const initialMode: AiMode =
      requestedAiMode || (userSettingsRow?.ai_mode === 'thinking' ? 'thinking' : 'fast');
    const initialVersion =
      requestedAiVersion ||
      (userSettingsRow?.ai_version && validateSelectableAiVersion(userSettingsRow.ai_version).valid
        ? validateSelectableAiVersion(userSettingsRow.ai_version).entry.id
        : DEFAULT_AI_VERSION_ID);
    await dbRun(
      `INSERT INTO conversations (id, user_id, title, version_tier, model_id, ai_mode, ai_version)
       VALUES (?, ?, ?, 'moonpro', ?, ?, ?)`,
      [convId, userId, initialTitle, normalizedUnderlyingModelId, initialMode, initialVersion]
    );
  }

  const convRow = (await dbFirst<Record<string, unknown>>(
    'SELECT * FROM conversations WHERE id = ?',
    [convId]
  )) as Record<string, unknown>;

  const effectiveAiMode: AiMode =
    requestedAiMode ||
    (convRow.ai_mode === 'thinking' || convRow.ai_mode === 'fast'
      ? (convRow.ai_mode as AiMode)
      : userSettingsRow?.ai_mode === 'thinking'
        ? 'thinking'
        : 'fast');

  const candidateVersion =
    requestedAiVersion ||
    (convRow.ai_version ? String(convRow.ai_version) : null) ||
    (userSettingsRow?.ai_version ? String(userSettingsRow.ai_version) : DEFAULT_AI_VERSION_ID);
  const resolvedVersionEntry = validateSelectableAiVersion(candidateVersion).entry;
  const effectiveAiVersion = resolvedVersionEntry.id;

  if (
    (requestedAiMode && convRow.ai_mode !== requestedAiMode) ||
    (requestedAiVersion && convRow.ai_version !== effectiveAiVersion)
  ) {
    await dbRun(
      "UPDATE conversations SET ai_mode = ?, ai_version = ?, updated_at = datetime('now') WHERE id = ?",
      [effectiveAiMode, effectiveAiVersion, convId]
    );
  }

  // Handle message persistence before streaming
  let userMessageId: string | null = null;
  if (!regenerateFromMessageId && !continueLast) {
    const cleanMsg = String(message || '').trim();
    if (!cleanMsg && (!Array.isArray(attachmentIds) || attachmentIds.length === 0)) {
      return c.json(
        { error: 'Message text or attachment is required.', code: 'VALIDATION_ERROR' },
        400
      );
    }
    userMessageId = crypto.randomUUID();
    const msgOps: Array<{ sql: string; params: unknown[] }> = [
      {
        sql: `INSERT INTO messages (id, conversation_id, role, content, attachments_json)
              VALUES (?, ?, 'user', ?, ?)`,
        params: [
          userMessageId,
          convId,
          cleanMsg,
          JSON.stringify(Array.isArray(attachmentIds) ? attachmentIds : []),
        ],
      },
    ];

    if (convRow.title === 'New Conversation' && cleanMsg) {
      msgOps.push({
        sql: "UPDATE conversations SET title = ?, updated_at = datetime('now') WHERE id = ?",
        params: [cleanMsg.slice(0, 72), convId],
      });
    } else {
      msgOps.push({
        sql: "UPDATE conversations SET updated_at = datetime('now') WHERE id = ?",
        params: [convId],
      });
    }
    await dbBatch(msgOps);
  } else if (regenerateFromMessageId) {
    await dbRun(
      "DELETE FROM messages WHERE id = ? AND conversation_id = ? AND role = 'assistant'",
      [String(regenerateFromMessageId), convId]
    );
  }

  // Gather conversation history
  const historyRows = await dbAll<{ role: string; content: string }>(
    'SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC',
    [convId]
  );

  const history = historyRows
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));

  if (continueLast && history.length > 0 && history[history.length - 1].role === 'assistant') {
    history.push({ role: 'user', content: 'Please continue from where you left off.' });
  }

  // Project instructions & files if linked
  let projectInstructions: string | undefined;
  const fileContext: Array<{ fileName: string; excerpt: string }> = [];

  if (convRow.project_id) {
    const [project, pFiles] = await Promise.all([
      dbFirst<{ instructions?: string }>(
        'SELECT instructions FROM projects WHERE id = ? AND user_id = ?',
        [convRow.project_id, userId]
      ),
      dbAll<{ original_name: string; extracted_text: string | null }>(
        `SELECT uf.original_name, uf.extracted_text
         FROM project_files pf
         JOIN uploaded_files uf ON uf.id = pf.file_id
         WHERE pf.project_id = ? AND uf.user_id = ?`,
        [convRow.project_id, userId]
      ),
    ]);
    if (project?.instructions) {
      projectInstructions = project.instructions;
    }
    for (const pf of pFiles) {
      if (pf.extracted_text) {
        fileContext.push({ fileName: pf.original_name, excerpt: pf.extracted_text.slice(0, 4000) });
      }
    }
  }

  // Attached files for this turn
  const normalizedAttachmentIds = Array.isArray(attachmentIds) ? attachmentIds.map(String) : [];
  if (normalizedAttachmentIds.length > 0) {
    const placeholders = normalizedAttachmentIds.map(() => '?').join(',');
    const attached = await dbAll<{ original_name: string; extracted_text: string | null }>(
      `SELECT original_name, extracted_text FROM uploaded_files WHERE user_id = ? AND id IN (${placeholders})`,
      [userId, ...normalizedAttachmentIds]
    );
    for (const f of attached) {
      if (f.extracted_text) {
        fileContext.push({ fileName: f.original_name, excerpt: f.extracted_text.slice(0, 6000) });
      }
    }
  }

  // Custom assistant instructions & tool allowlist if linked
  let assistantInstructions: string | undefined;
  let allowedAssistantTools: string[] | null = null;
  let effectiveModelId = normalizedUnderlyingModelId || (convRow.model_id ? String(convRow.model_id) : null);
  if (convRow.assistant_id) {
    const ast = await dbFirst<{ instructions: string; model_id: string | null; is_enabled: number }>(
      'SELECT instructions, model_id, is_enabled FROM custom_assistants WHERE id = ? AND user_id = ?',
      [convRow.assistant_id, userId]
    );
    if (ast && ast.is_enabled) {
      assistantInstructions = ast.instructions;
      if (!effectiveModelId && ast.model_id) effectiveModelId = ast.model_id;
      const astTools = await dbAll<{ tool_name: string }>(
        'SELECT tool_name FROM assistant_tools WHERE assistant_id = ? AND is_allowed = 1',
        [convRow.assistant_id]
      );
      allowedAssistantTools = astTools.map((t) => t.tool_name);
    }
  }

  // Memory retrieval
  const memoryContext: string[] = [];
  if (!userSettingsRow || userSettingsRow.memory_enabled === 1) {
    const queryText = String(message || history[history.length - 1]?.content || '');
    const memRows = await dbAll<{
      content: string;
      embedding_json: string | null;
      project_id: string | null;
    }>('SELECT content, embedding_json, project_id FROM memories WHERE user_id = ? AND is_active = 1', [
      userId,
    ]);

    const scored = memRows
      .filter((m) => !m.project_id || m.project_id === convRow.project_id)
      .map((m) => ({
        content: m.content,
        score: scoreTextSimilarity(queryText, m.content, m.embedding_json),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);

    for (const s of scored) {
      if (s.score > 0.05 || scored.length <= 2) {
        memoryContext.push(s.content);
      }
    }
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const controller = new AbortController();

  const reqSignal = c.req.raw.signal;
  if (reqSignal) {
    if (reqSignal.aborted) {
      controller.abort();
    } else {
      reqSignal.addEventListener('abort', () => controller.abort(), { once: true });
    }
  }

  let writeQueue: Promise<void> = Promise.resolve();
  const enqueueEvent = (event: string, data: Record<string, unknown>) => {
    const payload = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    writeQueue = writeQueue.then(() => writer.write(payload)).catch(() => {});
  };

  const startedAt = Date.now();

  void (async () => {
    try {
      enqueueEvent('meta', {
        conversationId: convId,
        userMessageId,
        aiMode: effectiveAiMode,
        aiVersion: effectiveAiVersion,
      });

      const activeUserPrompt = String(message || history[history.length - 1]?.content || '');
      const orchestrated = await orchestrateChatTools({
        userId,
        userRole,
        conversationId: convId!,
        modelId: effectiveModelId,
        aiMode: effectiveAiMode,
        aiVersion: effectiveAiVersion,
        prompt: activeUserPrompt,
        attachmentIds: normalizedAttachmentIds,
        allowedAssistantTools,
        onToolEvent: (evt) => {
          if (!controller.signal.aborted) {
            enqueueEvent('tool', evt as unknown as Record<string, unknown>);
          }
        },
      });

      const combinedFileContext = [...fileContext, ...orchestrated.extraFileContext];

      if (orchestrated.toolsUsed.length > 0 && !controller.signal.aborted) {
        enqueueEvent('tool', {
          toolId: 'synthesis',
          toolName: 'Answer Synthesis',
          status: 'running',
          label: 'Preparing answer...',
        });
      }

      let emittedThinkingComplete = false;
      const result = await streamLocalChat({
        messages: history,
        modelId: effectiveModelId,
        aiMode: effectiveAiMode,
        aiVersion: effectiveAiVersion,
        taskCategory: orchestrated.taskCategory,
        taskRestrictions: orchestrated.restrictions,
        projectInstructions,
        assistantInstructions,
        memoryContext,
        fileContext: combinedFileContext,
        toolContext: orchestrated.toolContext,
        temperature: typeof temperature === 'number' ? temperature : undefined,
        maxTokens: typeof maxTokens === 'number' ? maxTokens : undefined,
        signal: controller.signal,
        onReasoningProgress: (phase) => {
          if (controller.signal.aborted) return;
          if (phase === 'analyzing') {
            enqueueEvent('tool', {
              toolId: 'reasoning',
              toolName: 'Thinking Mode',
              status: 'running',
              label: 'Analyzing information...',
            });
          } else if (phase === 'preparing') {
            emittedThinkingComplete = true;
            enqueueEvent('tool', {
              toolId: 'reasoning',
              toolName: 'Thinking Mode',
              status: 'completed',
              label: 'Preparing answer...',
            });
          } else if (phase === 'validating') {
            enqueueEvent('tool', {
              toolId: 'code_validation',
              toolName: 'Code Validator',
              status: 'running',
              label: 'Validating generated code...',
            });
          }
        },
        onToken: (token) => {
          enqueueEvent('token', { token });
        },
      });

      if (result.validationSummary && !controller.signal.aborted) {
        enqueueEvent('tool', {
          toolId: 'code_validation',
          toolName: 'Code Validator',
          status: result.validationSummary.valid ? 'completed' : 'failed',
          label: result.validationSummary.repaired
            ? 'Code validated & refined'
            : result.validationSummary.valid
              ? 'Code & SVG validated'
              : 'Validation finished with warnings',
        });
      }

      if (orchestrated.toolsUsed.length > 0 && !controller.signal.aborted) {
        enqueueEvent('tool', {
          toolId: 'synthesis',
          toolName: 'Answer Synthesis',
          status: 'completed',
          label: 'Answer ready',
        });
      }
      if (effectiveAiMode === 'thinking' && !emittedThinkingComplete && !controller.signal.aborted) {
        enqueueEvent('tool', {
          toolId: 'reasoning',
          toolName: 'Thinking Mode',
          status: 'completed',
          label: 'Thinking complete',
        });
      }

      const finalToolsUsed = [...orchestrated.toolsUsed];
      if (result.validationSummary) {
        finalToolsUsed.push({
          toolId: 'code_validation',
          label: result.validationSummary.repaired
            ? 'Code validated & refined'
            : result.validationSummary.valid
              ? 'Code & SVG validated'
              : 'Validation completed',
          status: result.validationSummary.valid ? 'completed' : 'failed',
        });
      }

      const assistantMsgId = crypto.randomUUID();
      await dbBatch([
        {
          sql: `INSERT INTO messages (id, conversation_id, role, content, metadata_json)
                VALUES (?, ?, 'assistant', ?, ?)`,
          params: [
            assistantMsgId,
            convId,
            result.content,
            JSON.stringify({
              modelId: result.modelId,
              provider: result.provider,
              aiMode: result.aiMode,
              aiVersion: effectiveAiVersion,
              tokensEstimate: result.tokensEstimate,
              durationMs: Date.now() - startedAt,
              toolsUsed: finalToolsUsed,
              generatedFiles: orchestrated.generatedAssets,
              webSources: orchestrated.webSources,
              validationSummary: result.validationSummary,
            }),
          ],
        },
        {
          sql: "UPDATE conversations SET updated_at = datetime('now') WHERE id = ?",
          params: [convId],
        },
        {
          sql: `INSERT INTO usage_records (id, user_id, endpoint, action_type, tokens_estimate, duration_ms, status_code)
                VALUES (?, ?, '/api/chat/stream', 'chat_inference', ?, ?, 200)`,
          params: [crypto.randomUUID(), userId, result.tokensEstimate, Date.now() - startedAt],
        },
      ]);

      enqueueEvent('done', {
        conversationId: convId,
        messageId: assistantMsgId,
        modelId: result.modelId,
        provider: result.provider,
        aiMode: result.aiMode,
        aiVersion: effectiveAiVersion,
        tokensEstimate: result.tokensEstimate,
        toolsUsed: finalToolsUsed,
        generatedFiles: orchestrated.generatedAssets,
        webSources: orchestrated.webSources,
        validationSummary: result.validationSummary,
        finalContent: result.validationSummary?.repaired ? result.content : undefined,
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        const isUnavailable = err instanceof InferenceUnavailableError;
        const code = isUnavailable ? err.code : 'GENERATION_ERROR';
        const msg = err instanceof Error ? err.message : 'Local inference failed.';
        const remediation = isUnavailable
          ? err.remediation
          : 'Inspect server logs and local model configuration.';

        writeLog('WARN', 'Chat inference error', { userId, convId, code, message: msg });
        enqueueEvent('error', {
          conversationId: convId,
          code,
          error: msg,
          remediation,
        });
      }
    } finally {
      await writeQueue;
      await writer.close().catch(() => {});
    }
  })();

  return c.newResponse(readable, 200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
  });
});

export default chatRoutes;
