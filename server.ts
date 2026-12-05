import type { ExecutionContext, ScheduledController } from '@cloudflare/workers-types';
import { Hono } from 'hono';
import { ensureDatabaseSchema } from './backend/database/db.ts';
import adminRoutes from './backend/routes/adminRoutes.ts';
import apiV1Routes from './backend/routes/apiV1Routes.ts';
import assistantRoutes from './backend/routes/assistantRoutes.ts';
import authRoutes from './backend/routes/authRoutes.ts';
import chatRoutes from './backend/routes/chatRoutes.ts';
import conversationRoutes from './backend/routes/conversationRoutes.ts';
import dataRoutes from './backend/routes/dataRoutes.ts';
import fileRoutes from './backend/routes/fileRoutes.ts';
import memoryRoutes from './backend/routes/memoryRoutes.ts';
import multimodalRoutes from './backend/routes/multimodalRoutes.ts';
import projectRoutes from './backend/routes/projectRoutes.ts';
import researchRoutes from './backend/routes/researchRoutes.ts';
import settingsRoutes from './backend/routes/settingsRoutes.ts';
import toolsRoutes from './backend/routes/toolsRoutes.ts';
import workspaceRoutes from './backend/routes/workspaceRoutes.ts';
import { runWithWorkerContext, type ExecutionContextLike } from './backend/runtime/context.ts';
import type { HonoAppEnv } from './backend/runtime/types.ts';
import { createDatabaseBackup } from './backend/services/backupService.ts';
import { getCapabilitySnapshot } from './backend/services/capabilityService.ts';
import { writeLog } from './backend/services/logger.ts';
import { loadSystemPrompt } from './backend/services/promptService.ts';
import { cleanupExpiredTemporaryFiles } from './backend/services/storageService.ts';
import type { Env } from './env.d.ts';

function isCorsOriginAllowed(
  origin: string,
  rawHost: string,
  appUrl?: string
): boolean {
  let appUrlOrigin: string | null = null;
  if (appUrl) {
    try {
      appUrlOrigin = new URL(appUrl).origin;
    } catch {
      appUrlOrigin = null;
    }
  }

  try {
    const parsedOrigin = new URL(origin);
    if (
      rawHost &&
      (parsedOrigin.host === rawHost || parsedOrigin.hostname === rawHost.split(':')[0])
    ) {
      return true;
    }
    if (appUrlOrigin && origin === appUrlOrigin) {
      return true;
    }
    if (parsedOrigin.hostname === 'localhost' || parsedOrigin.hostname === '127.0.0.1') {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function createApp(options?: { promptKey?: string }): Hono<HonoAppEnv> {
  if (options?.promptKey) {
    loadSystemPrompt(options.promptKey);
  }

  const app = new Hono<HonoAppEnv>();

  // Bind AsyncLocalStorage worker environment for all request handlers and tests
  app.use('*', async (c, next) => {
    let executionCtx: ExecutionContextLike | undefined;
    try {
      executionCtx = c.executionCtx;
    } catch {
      executionCtx = undefined;
    }
    if (c.env && c.env.DB) {
      return runWithWorkerContext({ env: c.env, executionCtx }, () => next());
    }
    return next();
  });

  // Security headers + origin-validated CORS + OPTIONS preflight
  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header('X-Frame-Options', 'SAMEORIGIN');

    const origin = c.req.header('origin');
    const rawHost = String(c.req.header('x-forwarded-host') || c.req.header('host') || '')
      .split(',')[0]
      .trim();

    if (origin && isCorsOriginAllowed(origin, rawHost, c.env?.APP_URL)) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Vary', 'Origin');
      c.header('Access-Control-Allow-Credentials', 'true');
      c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
      c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }

    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }

    await next();
  });

  // Public capability & AI version catalog endpoint
  app.get('/api/capabilities', async (c) => {
    const snapshot = await getCapabilitySnapshot();
    return c.json(snapshot);
  });

  // Modular API routes
  app.route('/api/auth', authRoutes);
  app.route('/api/conversations', conversationRoutes);
  app.route('/api/chat', chatRoutes);
  app.route('/api/files', fileRoutes);
  app.route('/api/projects', projectRoutes);
  app.route('/api/memories', memoryRoutes);
  app.route('/api/assistants', assistantRoutes);
  app.route('/api/workspace', workspaceRoutes);
  app.route('/api/data', dataRoutes);
  app.route('/api/multimodal', multimodalRoutes);
  app.route('/api/research', researchRoutes);
  app.route('/api/settings', settingsRoutes);
  app.route('/api/tools', toolsRoutes);
  app.route('/api/admin', adminRoutes);

  // MoonPro Developer API v1
  app.route('/api/v1', apiV1Routes);

  // Unknown API routes return clean JSON 404
  app.all('/api/*', (c) => {
    return c.json({ error: 'API endpoint not found.', code: 'NOT_FOUND' }, 404);
  });

  // Static SPA assets (Cloudflare Workers Assets binding)
  app.all('*', async (c) => {
    if (c.env?.ASSETS) {
      const assetRes = await c.env.ASSETS.fetch(
        c.req.raw as unknown as Parameters<typeof c.env.ASSETS.fetch>[0]
      );
      return assetRes as unknown as Response;
    }
    return c.json({ error: 'Not found.', code: 'NOT_FOUND' }, 404);
  });

  app.onError((err, c) => {
    const message = err instanceof Error ? err.message : 'Unexpected server error';
    writeLog('ERROR', 'Unhandled Worker error', { message });
    return c.json(
      {
        error: 'An internal server error occurred. Details have been recorded in server logs.',
        code: 'INTERNAL_ERROR',
      },
      500
    );
  });

  return app;
}

const defaultApp = createApp();

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return runWithWorkerContext({ env, executionCtx: ctx }, () =>
      defaultApp.fetch(request, env, ctx)
    );
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runWithWorkerContext({ env, executionCtx: ctx }, async () => {
        await ensureDatabaseSchema(env.DB);
        await cleanupExpiredTemporaryFiles();
        const disableAutoBackup = String(
          (env as unknown as Record<string, unknown>).MOONPRO_DISABLE_AUTO_BACKUP || ''
        ).toLowerCase();
        if (disableAutoBackup !== 'true') {
          await createDatabaseBackup({ maxRetained: 10 });
        }
      })
    );
  },
};
