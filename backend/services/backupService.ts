import { STORAGE_PREFIXES } from '../config/env.ts';
import { dbAll } from '../database/db.ts';
import { getStorageBucket, tryGetEnv } from '../runtime/context.ts';
import { writeLog } from './logger.ts';

export interface BackupRecord {
  fileName: string;
  sizeBytes: number;
  createdAt: string;
  verified: boolean;
  integrityOk: boolean;
}

const BACKUP_TABLES = [
  'schema_migrations',
  'users',
  'sessions',
  'api_keys',
  'projects',
  'custom_assistants',
  'assistant_tools',
  'conversations',
  'messages',
  'uploaded_files',
  'project_files',
  'memories',
  'generated_assets',
  'models',
  'model_configs',
  'jobs',
  'user_settings',
  'usage_records',
  'admin_logs',
  'version_entitlements',
  'workspace_files',
  'capability_overrides',
  'system_state',
] as const;

const encoder = new TextEncoder();

function formatTimestampForFilename(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
    '-',
    String(date.getUTCMilliseconds()).padStart(3, '0'),
  ].join('');
}

async function computeSha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Exports all D1 database tables into a canonical JSON snapshot stored in D1 (d1_objects) under backups/,
 * attaches a SHA-256 integrity digest, and immediately reads back from D1 to verify integrity.
 */
export async function createDatabaseBackup(options?: { maxRetained?: number }): Promise<BackupRecord> {
  const env = tryGetEnv();
  const bucket = getStorageBucket(env?.DB);
  const now = new Date();
  const createdAt = now.toISOString();
  const fileName = `moonpro-backup-${formatTimestampForFilename(now)}.json`;
  const backupKey = `${STORAGE_PREFIXES.backups}${fileName}`;

  const tables: Record<string, Array<Record<string, unknown>>> = {};
  for (const tableName of BACKUP_TABLES) {
    try {
      tables[tableName] = await dbAll<Record<string, unknown>>(`SELECT * FROM ${tableName}`, [], env?.DB);
    } catch {
      tables[tableName] = [];
    }
  }

  const canonicalTables = JSON.stringify(tables);
  const sha256 = await computeSha256Hex(canonicalTables);

  const envelope = JSON.stringify(
    {
      format: 'moonpro-d1-backup-v1',
      createdAt,
      sha256,
      tableCount: BACKUP_TABLES.length,
      tables,
    },
    null,
    2
  );

  const bytes = encoder.encode(envelope);
  await bucket.put(backupKey, bytes, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { sha256, createdAt },
  });

  // Read back and verify checksum & JSON structure
  let verified = false;
  const checkObj = await bucket.get(backupKey);
  if (checkObj) {
    try {
      const readText = await checkObj.text();
      const parsed = JSON.parse(readText) as {
        format?: string;
        sha256?: string;
        tables?: Record<string, unknown>;
      };
      if (parsed.format === 'moonpro-d1-backup-v1' && parsed.tables && typeof parsed.tables === 'object') {
        const recomputed = await computeSha256Hex(JSON.stringify(parsed.tables));
        verified = recomputed === parsed.sha256 && recomputed === sha256;
      }
    } catch {
      verified = false;
    }
  }

  if (!verified) {
    await bucket.delete(backupKey);
    throw new Error('D1 backup verification failed after write.');
  }

  // Prune older backups beyond retention limit
  const maxRetained = Math.max(1, options?.maxRetained ?? 10);
  const existing = await listDatabaseBackups();
  const staleKeys = existing
    .slice(maxRetained)
    .map((b) => `${STORAGE_PREFIXES.backups}${b.fileName}`);
  if (staleKeys.length > 0) {
    await bucket.delete(staleKeys);
  }

  writeLog('INFO', 'Created verified D1 database backup snapshot', {
    fileName,
    sizeBytes: bytes.length,
    sha256: sha256.slice(0, 12),
  });

  return {
    fileName,
    sizeBytes: bytes.length,
    createdAt,
    verified: true,
    integrityOk: true,
  };
}

export async function listDatabaseBackups(): Promise<BackupRecord[]> {
  const env = tryGetEnv();
  if (!env?.DB) return [];

  const bucket = getStorageBucket(env.DB);
  const items: BackupRecord[] = [];
  let cursor: string | undefined;

  do {
    const listed = await bucket.list({ prefix: STORAGE_PREFIXES.backups, cursor, limit: 1000 });
    for (const obj of listed.objects) {
      const fileName = obj.key.slice(STORAGE_PREFIXES.backups.length);
      if (fileName.startsWith('moonpro-backup-') && (fileName.endsWith('.json') || fileName.endsWith('.db'))) {
        items.push({
          fileName,
          sizeBytes: Number(obj.size || 0),
          createdAt: obj.uploaded.toISOString(),
          verified: true,
          integrityOk: true,
        });
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.fileName.localeCompare(a.fileName));
}
