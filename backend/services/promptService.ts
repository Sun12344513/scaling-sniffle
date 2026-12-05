import { DEFAULT_PROMPT_1_0_1, DEFAULT_SYSTEM_PROMPT } from '../config/defaultPrompts.ts';
import { dbFirst, dbRun } from '../database/db.ts';
import { tryGetEnv } from '../runtime/context.ts';
import { writeLog } from './logger.ts';

export interface PromptState {
  content: string;
  versionHash: string;
  loadedAt: string;
  reloadCount: number;
  byteLength: number;
  lineCount: number;
}

const PROMPT_KEY_DEFAULT = 'system_prompt_default';
const textEncoder = new TextEncoder();

let cachedPrompt: PromptState | null = null;
const customPromptRegistry = new Map<string, string>();
const versionPromptCache = new Map<string, PromptState>();

function fnv1aHash12(input: string): string {
  // Deterministic synchronous 48-bit+ digest for instant prompt fingerprinting across V8 isolates
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(4, '0').slice(0, 4);
}

async function sha256Prefix12(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 6; i += 1) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function buildPromptState(raw: string, previousReloadCount = 0, versionHash?: string): PromptState {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length < 40) {
    throw new Error('Official system prompt is empty or invalid (minimum 40 characters required).');
  }
  return {
    content: raw,
    versionHash: versionHash || fnv1aHash12(raw),
    loadedAt: new Date().toISOString(),
    reloadCount: previousReloadCount + 1,
    byteLength: textEncoder.encode(raw).length,
    lineCount: raw.split('\n').length,
  };
}

export function registerCustomPromptOverride(key: string, content: string): void {
  customPromptRegistry.set(key, content);
}

export function loadSystemPrompt(customKeyOrDefault?: string): PromptState {
  let raw: string;
  if (customKeyOrDefault) {
    if (customPromptRegistry.has(customKeyOrDefault)) {
      raw = customPromptRegistry.get(customKeyOrDefault)!;
    } else if (customKeyOrDefault === 'prompt.txt' || customKeyOrDefault.endsWith('/prompt.txt')) {
      raw = DEFAULT_SYSTEM_PROMPT;
    } else if (customKeyOrDefault === 'prompt-1.0.1.txt' || customKeyOrDefault.endsWith('/prompt-1.0.1.txt')) {
      raw = DEFAULT_PROMPT_1_0_1;
    } else {
      const err = new Error(`Official system prompt source is missing: ${customKeyOrDefault}`);
      writeLog('ERROR', 'System prompt missing on load', { path: customKeyOrDefault });
      throw err;
    }
  } else {
    raw = cachedPrompt?.content || DEFAULT_SYSTEM_PROMPT;
  }

  const trimmed = raw.trim();
  if (!trimmed || trimmed.length < 40) {
    const err = new Error('Official system prompt ai/prompt.txt is empty or invalid.');
    writeLog('ERROR', 'System prompt empty or invalid', { length: trimmed.length });
    throw err;
  }

  cachedPrompt = buildPromptState(raw, cachedPrompt?.reloadCount ?? 0);
  writeLog('INFO', 'Loaded MoonPro system prompt', {
    versionHash: cachedPrompt.versionHash,
    reloadCount: cachedPrompt.reloadCount,
  });
  return cachedPrompt;
}

export function getSystemPrompt(customKey?: string): PromptState {
  if (customKey) {
    return loadVersionedPrompt(customKey);
  }
  if (!cachedPrompt) {
    return loadSystemPrompt();
  }
  return cachedPrompt;
}

export function loadVersionedPrompt(promptKey: string): PromptState {
  if (versionPromptCache.has(promptKey)) {
    return versionPromptCache.get(promptKey)!;
  }
  let raw: string | undefined;
  if (customPromptRegistry.has(promptKey)) {
    raw = customPromptRegistry.get(promptKey);
  } else if (promptKey === 'prompt.txt' || promptKey.endsWith('/prompt.txt')) {
    raw = DEFAULT_SYSTEM_PROMPT;
  } else if (promptKey === 'prompt-1.0.1.txt' || promptKey.endsWith('/prompt-1.0.1.txt')) {
    raw = DEFAULT_PROMPT_1_0_1;
  }

  if (raw === undefined) {
    throw new Error(`Version system prompt is missing: ${promptKey}`);
  }
  const state = buildPromptState(raw, 0);
  versionPromptCache.set(promptKey, state);
  return state;
}

export function getSystemPromptForAiVersion(aiVersionId: string): PromptState {
  if (aiVersionId === 'moonpro-1.0.1') {
    return loadVersionedPrompt('prompt-1.0.1.txt');
  }
  return getSystemPrompt();
}

export async function refreshSystemPromptFromDb(): Promise<PromptState> {
  const env = tryGetEnv();
  let raw = DEFAULT_SYSTEM_PROMPT;
  if (env?.DB) {
    try {
      const row = await dbFirst<{ value_json?: string }>(
        'SELECT value_json FROM system_state WHERE key = ?',
        [PROMPT_KEY_DEFAULT],
        env.DB
      );
      if (row?.value_json) {
        const parsed = JSON.parse(row.value_json) as { content?: string };
        if (parsed.content && parsed.content.trim().length >= 40) {
          raw = parsed.content;
        }
      }
    } catch {
      // Fall back to default bundled prompt if DB override unavailable
    }
  }
  const hash = await sha256Prefix12(raw);
  cachedPrompt = buildPromptState(raw, cachedPrompt?.reloadCount ?? 0, hash);
  return cachedPrompt;
}

export async function updateSystemPrompt(newContent: string, adminUserId: string): Promise<PromptState> {
  const trimmed = (newContent || '').trim();
  if (trimmed.length < 40) {
    throw new Error('System prompt must be at least 40 characters.');
  }
  const byteLength = textEncoder.encode(newContent).length;
  if (byteLength > 64 * 1024) {
    throw new Error('System prompt exceeds 64 KB safety limit.');
  }

  const hash = await sha256Prefix12(newContent);
  const env = tryGetEnv();
  if (env?.DB) {
    await dbRun(
      `INSERT INTO system_state (key, value_json, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`,
      [PROMPT_KEY_DEFAULT, JSON.stringify({ content: newContent, updatedBy: adminUserId })],
      env.DB
    );
  }

  cachedPrompt = buildPromptState(newContent, cachedPrompt?.reloadCount ?? 0, hash);
  writeLog('AUDIT', 'System prompt updated by administrator', { adminUserId, versionHash: hash });
  return cachedPrompt;
}
