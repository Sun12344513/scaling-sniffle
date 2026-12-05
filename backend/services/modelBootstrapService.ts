import { DEFAULT_MODEL_CONFIG } from '../config/defaultPrompts.ts';
import { getConfig, isAllowedInferenceUrl, STORAGE_PREFIXES } from '../config/env.ts';
import { dbFirst, dbRun } from '../database/db.ts';
import { getStorageBucket, tryGetEnv } from '../runtime/context.ts';
import { writeLog } from './logger.ts';

export const DEFAULT_MODEL_REPOSITORY = 'https://huggingface.co/Qwen/Qwen3-0.6B-GGUF';
export const DEFAULT_MODEL_URL =
  'https://huggingface.co/Qwen/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q8_0.gguf';
export const DEFAULT_MODEL_FILENAME = 'Qwen3-0.6B-Q8_0.gguf';
export const DEFAULT_MODEL_SHA256 =
  '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031';
export const DEFAULT_MODEL_BYTES = 639446688;

export type BootstrapStage =
  | 'idle'
  | 'checking_local_models'
  | 'preparing_installation'
  | 'downloading_model'
  | 'verifying_model'
  | 'initializing_engine'
  | 'testing_model'
  | 'ready'
  | 'hardware_insufficient'
  | 'download_failed'
  | 'inference_test_failed'
  | 'engine_offline';

export interface BootstrapStatusSnapshot {
  stage: BootstrapStage;
  stageLabel: string;
  progressPercent: number;
  downloadedBytes: number;
  totalBytes: number;
  activeModelId: string | null;
  activeModelName: string | null;
  modelPath: string | null;
  usingDefaultUrl: boolean;
  customModelUrl: string;
  defaultModelRepository: string;
  defaultModelUrl: string;
  engineOnline: boolean;
  engineEndpointConfigured: boolean;
  errorMessage: string | null;
  remediation: string | null;
  lastTestedAt: string | null;
  updatedAt: string;
}

export interface ModelConfigFile {
  version?: string;
  defaultProvider?: string;
  modelsDir?: string;
  defaultModel?: {
    modelId?: string;
    name?: string;
    repository?: string;
    downloadUrl?: string;
    fileName?: string;
    localPath?: string;
    quantization?: string;
    sha256?: string;
    expectedBytes?: number;
    minRamMb?: number;
    minDiskMb?: number;
  };
  customModelUrl?: string;
  context?: {
    contextLength?: number;
    maxTokens?: number;
    threads?: number;
    parallel?: number;
  };
  endpoint?: {
    host?: string;
    port?: number;
    url?: string;
  };
  engine?: {
    binaryDir?: string;
    releaseUrl?: string;
  };
  startup?: {
    autoInstallDefault?: boolean;
    autoStartEngine?: boolean;
    healthTimeoutMs?: number;
  };
  installationStatus?: {
    state?: string;
    message?: string;
    updatedAt?: string | null;
  };
  [key: string]: unknown;
}

const MODEL_CONFIG_STATE_KEY = 'model_config_state';

const STAGE_LABELS: Record<BootstrapStage, string> = {
  idle: 'Checking inference endpoints',
  checking_local_models: 'Checking inference endpoints',
  preparing_installation: 'Preparing configuration',
  downloading_model: 'Downloading model',
  verifying_model: 'Verifying model',
  initializing_engine: 'Connecting inference engine',
  testing_model: 'Testing model',
  ready: 'Ready',
  hardware_insufficient: 'Hardware insufficient',
  download_failed: 'Configuration failed',
  inference_test_failed: 'Inference test failed',
  engine_offline: 'Inference engine offline',
};

let cachedConfig: ModelConfigFile = structuredClone(DEFAULT_MODEL_CONFIG);

let statusState: BootstrapStatusSnapshot = {
  stage: 'engine_offline',
  stageLabel: STAGE_LABELS.engine_offline,
  progressPercent: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  activeModelId: null,
  activeModelName: null,
  modelPath: null,
  usingDefaultUrl: true,
  customModelUrl: '',
  defaultModelRepository: DEFAULT_MODEL_REPOSITORY,
  defaultModelUrl: DEFAULT_MODEL_URL,
  engineOnline: false,
  engineEndpointConfigured: false,
  errorMessage: 'No inference endpoint configured. Set MOONPRO_LLAMACPP_URL, MOONPRO_OLLAMA_URL, or enable Cloudflare Workers AI.',
  remediation: 'Configure a reachable inference URL in Wrangler environment variables or Admin Console.',
  lastTestedAt: null,
  updatedAt: new Date().toISOString(),
};

export function readModelConfig(): ModelConfigFile {
  return cachedConfig;
}

export async function readModelConfigFromDb(): Promise<ModelConfigFile> {
  const env = tryGetEnv();
  if (!env?.DB) return cachedConfig;
  try {
    const row = await dbFirst<{ value_json?: string }>(
      'SELECT value_json FROM system_state WHERE key = ?',
      [MODEL_CONFIG_STATE_KEY],
      env.DB
    );
    if (row?.value_json) {
      cachedConfig = { ...DEFAULT_MODEL_CONFIG, ...(JSON.parse(row.value_json) as ModelConfigFile) };
    }
  } catch {
    // retain cached defaults
  }
  return cachedConfig;
}

async function writeModelConfigToDb(cfg: ModelConfigFile): Promise<void> {
  cachedConfig = cfg;
  const env = tryGetEnv();
  if (!env?.DB) return;
  try {
    await dbRun(
      `INSERT INTO system_state (key, value_json, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`,
      [MODEL_CONFIG_STATE_KEY, JSON.stringify(cfg)],
      env.DB
    );
  } catch (err) {
    writeLog('WARN', 'Unable to persist model_config_state in D1', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function resolveEffectiveModelSource(customUrlOverride?: string): {
  url: string;
  usingDefault: boolean;
  fileName: string;
  expectedSha256: string | null;
  expectedBytes: number | null;
} {
  const fileCfg = readModelConfig();
  const rawCustom =
    customUrlOverride !== undefined
      ? customUrlOverride.trim()
      : String(fileCfg.customModelUrl || '').trim();

  if (rawCustom) {
    let parsed: URL;
    try {
      parsed = new URL(rawCustom);
    } catch {
      throw new Error('Custom model URL is not a valid URL.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Custom model URL must use http:// or https://.');
    }
    const base = parsed.pathname.split('/').pop() || DEFAULT_MODEL_FILENAME;
    const safeName = base.toLowerCase().endsWith('.gguf')
      ? base.replace(/[^\w.-]+/g, '_')
      : `${base.replace(/[^\w.-]+/g, '_')}.gguf`;
    const isSameAsDefault = rawCustom === DEFAULT_MODEL_URL;
    return {
      url: rawCustom,
      usingDefault: isSameAsDefault,
      fileName: safeName,
      expectedSha256: isSameAsDefault ? DEFAULT_MODEL_SHA256 : null,
      expectedBytes: isSameAsDefault ? DEFAULT_MODEL_BYTES : null,
    };
  }

  return {
    url: fileCfg.defaultModel?.downloadUrl || DEFAULT_MODEL_URL,
    usingDefault: true,
    fileName: fileCfg.defaultModel?.fileName || DEFAULT_MODEL_FILENAME,
    expectedSha256: fileCfg.defaultModel?.sha256 || DEFAULT_MODEL_SHA256,
    expectedBytes: fileCfg.defaultModel?.expectedBytes || DEFAULT_MODEL_BYTES,
  };
}

async function probeLlamaEndpoint(baseUrl: string): Promise<boolean> {
  if (!baseUrl) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1200);
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: ctrl.signal });
    if (!res.ok) return false;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('application/json')) return false;
    const data = (await res.json()) as { status?: string; slots_idle?: unknown };
    return data.status === 'ok' || 'slots_idle' in data;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function probeOllamaEndpoint(baseUrl: string): Promise<string[]> {
  if (!baseUrl) return [];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1200);
  try {
    const res = await fetch(`${baseUrl}/api/tags`, { signal: ctrl.signal });
    if (!res.ok) return [];
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('application/json')) return [];
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    return (data.models || []).map((m) => m.name).filter((n): n is string => Boolean(n));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function initializeModelBootstrap(): Promise<BootstrapStatusSnapshot> {
  const cfg = getConfig();
  const env = tryGetEnv();
  const fileCfg = await readModelConfigFromDb();

  const customUrl = String(fileCfg.customModelUrl || '').trim();
  const effectiveLlamaUrl =
    isAllowedInferenceUrl(customUrl) && !customUrl.toLowerCase().endsWith('.gguf')
      ? customUrl.replace(/\/$/, '')
      : cfg.llamacppUrl;

  const [llamaOnline, ollamaModels] = await Promise.all([
    probeLlamaEndpoint(effectiveLlamaUrl),
    probeOllamaEndpoint(cfg.ollamaUrl),
  ]);

  if (ollamaModels.length > 0) {
    statusState = {
      ...statusState,
      stage: 'ready',
      stageLabel: STAGE_LABELS.ready,
      progressPercent: 100,
      activeModelId: `ollama:${ollamaModels[0]}`,
      activeModelName: ollamaModels[0],
      engineOnline: true,
      engineEndpointConfigured: true,
      errorMessage: null,
      remediation: null,
      lastTestedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    return statusState;
  }

  if (llamaOnline) {
    statusState = {
      ...statusState,
      stage: 'ready',
      stageLabel: STAGE_LABELS.ready,
      progressPercent: 100,
      activeModelId: 'llamacpp:active-server',
      activeModelName: 'Remote llama.cpp Server',
      engineOnline: true,
      engineEndpointConfigured: true,
      errorMessage: null,
      remediation: null,
      lastTestedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    return statusState;
  }

  if (cfg.enableWorkersAi && env?.AI) {
    statusState = {
      ...statusState,
      stage: 'ready',
      stageLabel: STAGE_LABELS.ready,
      progressPercent: 100,
      activeModelId: `workers-ai:${cfg.workersAiModel}`,
      activeModelName: cfg.workersAiModel,
      engineOnline: true,
      engineEndpointConfigured: true,
      errorMessage: null,
      remediation: null,
      lastTestedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    return statusState;
  }

  // Check if D1 object storage holds any GGUF artifacts
  let storedModelsCount = 0;
  if (env?.DB) {
    try {
      const bucket = getStorageBucket(env.DB);
      const listed = await bucket.list({ prefix: STORAGE_PREFIXES.models, limit: 10 });
      storedModelsCount = listed.objects.filter((o) => o.key.toLowerCase().endsWith('.gguf')).length;
    } catch {
      // ignore D1 model scan failure
    }
  }

  statusState = {
    ...statusState,
    stage: 'engine_offline',
    stageLabel: STAGE_LABELS.engine_offline,
    progressPercent: 0,
    activeModelId: null,
    activeModelName: null,
    engineOnline: false,
    engineEndpointConfigured: Boolean(effectiveLlamaUrl || cfg.ollamaUrl || cfg.enableWorkersAi),
    customModelUrl: customUrl,
    usingDefaultUrl: !customUrl,
    errorMessage:
      storedModelsCount > 0
        ? 'GGUF artifacts found in D1 storage, but Cloudflare Workers cannot execute native llama-server binaries. Configure an HTTP/HTTPS inference endpoint.'
        : 'No remote inference endpoint or Cloudflare Workers AI binding is active.',
    remediation:
      'Set MOONPRO_LLAMACPP_URL / MOONPRO_OLLAMA_URL in Worker environment variables or register an inference adapter in Admin Console.',
    updatedAt: new Date().toISOString(),
  };

  return statusState;
}

export function getBootstrapStatus(): BootstrapStatusSnapshot {
  return { ...statusState };
}

export function getManagedLlamacppUrl(): string | null {
  const cfg = getConfig();
  return cfg.llamacppUrl || null;
}

export async function updateCustomModelUrl(customUrl: string): Promise<BootstrapStatusSnapshot> {
  const trimmed = customUrl.trim();
  if (trimmed) {
    resolveEffectiveModelSource(trimmed);
  }
  const fileCfg = await readModelConfigFromDb();
  fileCfg.customModelUrl = trimmed;
  await writeModelConfigToDb(fileCfg);

  const source = resolveEffectiveModelSource(trimmed);
  statusState = {
    ...statusState,
    customModelUrl: trimmed,
    usingDefaultUrl: source.usingDefault,
    updatedAt: new Date().toISOString(),
  };
  return getBootstrapStatus();
}

export async function triggerModelBootstrapRetry(): Promise<BootstrapStatusSnapshot> {
  return initializeModelBootstrap();
}
