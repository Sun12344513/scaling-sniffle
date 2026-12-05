import type { Env } from '../../env.d.ts';
import { tryGetEnv } from '../runtime/context.ts';

export const MAX_API_KEYS_PER_PROFILE = 20;

export const STORAGE_PREFIXES = {
  uploads: 'uploads/',
  generated: 'generated/',
  generatedImages: 'generated/images/',
  generatedVideos: 'generated/videos/',
  generatedAudio: 'generated/audio/',
  generatedFiles: 'generated/files/',
  temporary: 'temporary/',
  backups: 'backups/',
  models: 'models/',
} as const;

export function isPrivateOrLocalInferenceUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === '127.0.0.1' ||
      host === 'localhost' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.endsWith('.internal') ||
      host.endsWith('.local')
    );
  } catch {
    return false;
  }
}

export function isAllowedInferenceUrl(rawUrl: string): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:') return isPrivateOrLocalInferenceUrl(rawUrl.trim());
    return false;
  } catch {
    return false;
  }
}

export function getConfig(envOverride?: Partial<Env>) {
  const env = envOverride ?? tryGetEnv();
  const rawLlamaUrl = String(env?.MOONPRO_LLAMACPP_URL || '').trim();
  const rawOllamaUrl = String(env?.MOONPRO_OLLAMA_URL || '').trim();
  const enableWorkersAi = String(env?.ENABLE_WORKERS_AI || 'false').toLowerCase() === 'true';

  return {
    port: 3000,
    nodeEnv: env?.NODE_ENV || 'production',
    appUrl: env?.APP_URL || 'http://localhost:3000',
    sessionTtlMs: 7 * 24 * 60 * 60 * 1000,
    maxUploadBytes: 50 * 1024 * 1024, // 50 MB
    enableWorkersAi,
    workersAiModel: env?.MOONPRO_WORKERS_AI_MODEL || '@cf/qwen/qwen2.5-7b-instruct-fast',
    llamacppUrl: isAllowedInferenceUrl(rawLlamaUrl) ? rawLlamaUrl.replace(/\/$/, '') : '',
    ollamaUrl: isAllowedInferenceUrl(rawOllamaUrl) ? rawOllamaUrl.replace(/\/$/, '') : '',
    inferenceAuthToken: env?.MOONPRO_INFERENCE_AUTH_TOKEN || '',
  };
}
