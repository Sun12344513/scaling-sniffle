import { dbAll, dbRun } from '../database/db.ts';
import { tryGetEnv, waitUntilSafe } from '../runtime/context.ts';

type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'AUDIT';

function redactSecrets(value: string): string {
  return value
    .replace(/(mp_live_[a-zA-Z0-9_-]+)/g, '[REDACTED_API_KEY]')
    .replace(/(Bearer\s+)[a-zA-Z0-9._-]+/gi, '$1[REDACTED_TOKEN]')
    .replace(/("password"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2')
    .replace(/("passwordHash"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2');
}

export function writeLog(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
  const safeMessage = redactSecrets(message);
  const safeMeta = meta ? (JSON.parse(redactSecrets(JSON.stringify(meta))) as Record<string, unknown>) : {};
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message: safeMessage,
    ...(meta ? { meta: safeMeta } : {}),
  };

  if (level === 'ERROR') {
    console.error(JSON.stringify(entry));
  } else if (level === 'WARN') {
    console.warn(JSON.stringify(entry));
  } else {
    console.log(JSON.stringify(entry));
  }

  const env = tryGetEnv();
  if (!env?.DB) return;

  const dbLevel = level === 'ERROR' ? 'error' : level === 'WARN' ? 'warn' : 'info';
  const storedMeta = level === 'AUDIT' ? { ...safeMeta, audit: true } : safeMeta;
  waitUntilSafe(
    dbRun(
      'INSERT INTO server_logs (id, level, message, meta_json) VALUES (?, ?, ?, ?)',
      [crypto.randomUUID(), dbLevel, safeMessage, JSON.stringify(storedMeta)],
      env.DB
    )
  );
}

export async function readRecentLogs(limit = 100): Promise<Array<Record<string, unknown>>> {
  const env = tryGetEnv();
  if (!env?.DB) return [];
  try {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 500);
    const rows = await dbAll<Record<string, unknown>>(
      'SELECT id, level, message, meta_json, created_at FROM server_logs ORDER BY created_at DESC LIMIT ?',
      [safeLimit],
      env.DB
    );
    return rows.map((row) => {
      let parsedMeta: Record<string, unknown> = {};
      try {
        parsedMeta = JSON.parse(String(row.meta_json || '{}')) as Record<string, unknown>;
      } catch {
        parsedMeta = {};
      }
      return {
        timestamp: row.created_at,
        level: parsedMeta.audit ? 'AUDIT' : String(row.level || 'info').toUpperCase(),
        message: row.message,
        ...(Object.keys(parsedMeta).length > 0 ? { meta: parsedMeta } : {}),
      };
    });
  } catch {
    return [];
  }
}
