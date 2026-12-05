import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { getDbBinding } from '../runtime/context.ts';

const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    bearer_hash TEXT,
    user_agent TEXT,
    ip_address TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL DEFAULT 'chat,files,projects',
    rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'deleted')),
    deleted_at TEXT,
    last_used_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    instructions TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS custom_assistants (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    instructions TEXT NOT NULL DEFAULT '',
    model_id TEXT,
    is_enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS assistant_tools (
    id TEXT PRIMARY KEY,
    assistant_id TEXT NOT NULL REFERENCES custom_assistants(id) ON DELETE CASCADE,
    tool_name TEXT NOT NULL,
    is_allowed INTEGER NOT NULL DEFAULT 1,
    UNIQUE(assistant_id, tool_name)
  )`,
  `CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    assistant_id TEXT REFERENCES custom_assistants(id) ON DELETE SET NULL,
    title TEXT NOT NULL DEFAULT 'New Conversation',
    version_tier TEXT NOT NULL DEFAULT 'moonpro',
    model_id TEXT,
    ai_mode TEXT CHECK (ai_mode IN ('fast', 'thinking')),
    ai_version TEXT,
    is_pinned INTEGER NOT NULL DEFAULT 0,
    is_archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
    content TEXT NOT NULL,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    feedback TEXT CHECK (feedback IN ('up', 'down', NULL)),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS uploaded_files (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    original_name TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    storage_path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    extracted_text TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS project_files (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    file_id TEXT NOT NULL REFERENCES uploaded_files(id) ON DELETE CASCADE,
    added_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(project_id, file_id)
  )`,
  `CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    category TEXT NOT NULL DEFAULT 'preference',
    content TEXT NOT NULL,
    embedding_json TEXT,
    source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS generated_assets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    asset_type TEXT NOT NULL CHECK (asset_type IN ('file', 'image', 'video', 'audio')),
    file_name TEXT NOT NULL,
    format TEXT NOT NULL,
    storage_path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    expires_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS models (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    modality TEXT NOT NULL DEFAULT 'text',
    file_path TEXT,
    endpoint_url TEXT,
    context_length INTEGER NOT NULL DEFAULT 8192,
    ram_required_mb INTEGER NOT NULL DEFAULT 4096,
    is_installed INTEGER NOT NULL DEFAULT 0,
    is_loaded INTEGER NOT NULL DEFAULT 0,
    capabilities_json TEXT NOT NULL DEFAULT '[]',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS model_configs (
    id TEXT PRIMARY KEY,
    model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    temperature REAL NOT NULL DEFAULT 0.7,
    top_p REAL NOT NULL DEFAULT 0.9,
    max_tokens INTEGER NOT NULL DEFAULT 2048,
    context_length INTEGER NOT NULL DEFAULT 8192,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    job_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
    progress INTEGER NOT NULL DEFAULT 0,
    input_json TEXT NOT NULL DEFAULT '{}',
    result_json TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    theme TEXT NOT NULL DEFAULT 'dark',
    language TEXT NOT NULL DEFAULT 'en',
    preferred_model_id TEXT,
    ai_mode TEXT NOT NULL DEFAULT 'fast' CHECK (ai_mode IN ('fast', 'thinking')),
    ai_version TEXT NOT NULL DEFAULT 'moonpro-1.0.0',
    memory_enabled INTEGER NOT NULL DEFAULT 1,
    memory_privacy_mode TEXT NOT NULL DEFAULT 'standard',
    voice_input_enabled INTEGER NOT NULL DEFAULT 1,
    voice_tts_enabled INTEGER NOT NULL DEFAULT 0,
    preferred_voice TEXT DEFAULT 'default',
    conversation_privacy TEXT NOT NULL DEFAULT 'private',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS usage_records (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
    endpoint TEXT NOT NULL,
    action_type TEXT NOT NULL,
    tokens_estimate INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    status_code INTEGER NOT NULL DEFAULT 200,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS admin_logs (
    id TEXT PRIMARY KEY,
    admin_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS version_entitlements (
    version_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    badge_label TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('available', 'locked', 'coming_soon', 'disabled_by_admin')),
    description TEXT NOT NULL,
    capabilities_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS workspace_files (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    language TEXT NOT NULL DEFAULT 'markdown',
    mode TEXT NOT NULL DEFAULT 'code' CHECK (mode IN ('code', 'document')),
    content TEXT NOT NULL DEFAULT '',
    version_history_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS capability_overrides (
    capability_id TEXT PRIMARY KEY,
    admin_disabled INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS server_logs (
    id TEXT PRIMARY KEY,
    level TEXT NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error')),
    message TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS system_state (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS d1_objects (
    key TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    custom_metadata TEXT NOT NULL DEFAULT '{}',
    etag TEXT NOT NULL,
    uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS d1_object_chunks (
    object_key TEXT NOT NULL REFERENCES d1_objects(key) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (object_key, chunk_index)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_bearer ON sessions(bearer_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_api_keys_user_status ON api_keys(user_id, status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_files_user ON uploaded_files(user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_user ON memories(user_id, is_active)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_records(user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_server_logs_created ON server_logs(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_d1_objects_uploaded ON d1_objects(uploaded_at DESC)`,
  `INSERT OR IGNORE INTO version_entitlements (version_id, display_name, badge_label, status, description, capabilities_json)
   VALUES (
     'moonpro',
     'MoonPro',
     'Available',
     'available',
     'The main MoonPro AI experience.',
     '["chat_inference","conversation_history","coding_assistance","file_upload","document_analysis","vision_understanding","data_analysis","file_generation","projects","memory","workspace","custom_assistants","web_research","developer_api"]'
   )`,
  `INSERT OR IGNORE INTO version_entitlements (version_id, display_name, badge_label, status, description, capabilities_json)
   VALUES (
     'moonpro_plus',
     'MoonPro+',
     'Coming Soon / Locked',
     'locked',
     'An upcoming expanded AI experience.',
     '["advanced_reasoning","image_generation","advanced_vision","expanded_context","advanced_data_analysis"]'
   )`,
  `INSERT OR IGNORE INTO version_entitlements (version_id, display_name, badge_label, status, description, capabilities_json)
   VALUES (
     'moonpro_plusplus',
     'MoonPro++',
     'Coming Soon / Locked',
     'locked',
     'An upcoming advanced multimodal AI experience.',
     '["video_generation","advanced_video_understanding","realtime_voice","multimodal_workflows"]'
   )`,
  `INSERT OR IGNORE INTO schema_migrations (version, name) VALUES
    (1, 'initial_moonpro_schema'),
    (2, 'add_session_bearer_hash'),
    (3, 'api_keys_lifecycle_and_version_copy'),
    (4, 'add_ai_mode_to_settings_and_conversations'),
    (5, 'add_ai_version_to_settings_and_conversations'),
    (6, 'worker_server_logs_and_system_state'),
    (7, 'd1_object_storage')`,
];

const initializedDbs = new WeakSet<D1Database>();
const inFlightInit = new WeakMap<D1Database, Promise<void>>();

export async function ensureDatabaseSchema(explicitDb?: D1Database): Promise<D1Database> {
  const db = getDbBinding(explicitDb);
  if (initializedDbs.has(db)) {
    return db;
  }

  let promise = inFlightInit.get(db);
  if (!promise) {
    promise = (async () => {
      try {
        await db.prepare('PRAGMA foreign_keys = ON').run();
      } catch {
        // D1 enforces foreign keys automatically
      }
      // Fast probe to avoid full DDL batch if schema v7 is already present
      try {
        const check = await db
          .prepare(
            "SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name IN ('system_state', 'd1_object_chunks')"
          )
          .first<{ c?: number }>();
        if (Number(check?.c || 0) >= 2) {
          const vCount = await db
            .prepare('SELECT COUNT(*) as c FROM version_entitlements')
            .first<{ c: number }>();
          if (Number(vCount?.c || 0) >= 3) {
            initializedDbs.add(db);
            return;
          }
        }
      } catch {
        // Proceed to initialize full schema
      }

      const stmts = SCHEMA_STATEMENTS.map((sql) => db.prepare(sql));
      await db.batch(stmts);
      initializedDbs.add(db);
    })();
    inFlightInit.set(db, promise);
  }

  try {
    await promise;
  } finally {
    inFlightInit.delete(db);
  }
  return db;
}

export async function initDatabase(explicitDb?: D1Database): Promise<D1Database> {
  return ensureDatabaseSchema(explicitDb);
}

export async function getDb(explicitDb?: D1Database): Promise<D1Database> {
  return ensureDatabaseSchema(explicitDb);
}

export async function dbFirst<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
  explicitDb?: D1Database
): Promise<T | null> {
  const db = await getDb(explicitDb);
  const stmt = params.length ? db.prepare(sql).bind(...params) : db.prepare(sql);
  const result = await stmt.first<T>();
  return result ?? null;
}

export async function dbAll<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
  explicitDb?: D1Database
): Promise<T[]> {
  const db = await getDb(explicitDb);
  const stmt = params.length ? db.prepare(sql).bind(...params) : db.prepare(sql);
  const result = await stmt.all<T>();
  return result.results ?? [];
}

export async function dbRun(
  sql: string,
  params: unknown[] = [],
  explicitDb?: D1Database
): Promise<{ changes: number }> {
  const db = await getDb(explicitDb);
  const stmt = params.length ? db.prepare(sql).bind(...params) : db.prepare(sql);
  const result = await stmt.run();
  return { changes: Number(result.meta?.changes ?? 0) };
}

export interface BatchQuery {
  sql: string;
  params?: unknown[];
}

export async function dbBatch(queries: BatchQuery[], explicitDb?: D1Database): Promise<void> {
  if (!queries.length) return;
  const db = await getDb(explicitDb);
  const prepared: D1PreparedStatement[] = queries.map((q) =>
    q.params && q.params.length ? db.prepare(q.sql).bind(...q.params) : db.prepare(q.sql)
  );
  await db.batch(prepared);
}

export function resetDbInitializationCache(): void {
  // Helper no-op for test clarity; WeakSet tracks by binding instance
}
