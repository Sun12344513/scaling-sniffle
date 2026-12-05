import { STORAGE_PREFIXES } from '../config/env.ts';
import { dbFirst } from '../database/db.ts';
import { getStorageBucket, tryGetEnv } from '../runtime/context.ts';
import { writeLog } from './logger.ts';

export interface DirectoryUsage {
  label: string;
  relativePath: string;
  fileCount: number;
  totalBytes: number;
}

export interface StorageTelemetry {
  totalBytes: number;
  totalFiles: number;
  buckets: DirectoryUsage[];
  databaseBytes: number;
  uploadsBytes: number;
  generatedFilesBytes: number;
  generatedImagesBytes: number;
  generatedVideosBytes: number;
  generatedAudioBytes: number;
  temporaryBytes: number;
  backupsBytes: number;
  lastCheckedAt: string;
}

async function scanD1PrefixStats(prefix: string): Promise<{ fileCount: number; totalBytes: number }> {
  const env = tryGetEnv();
  if (!env?.DB) return { fileCount: 0, totalBytes: 0 };

  const bucket = getStorageBucket(env.DB);
  let fileCount = 0;
  let totalBytes = 0;
  let cursor: string | undefined;

  do {
    const listed = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const obj of listed.objects) {
      fileCount += 1;
      totalBytes += Number(obj.size || 0);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  return { fileCount, totalBytes };
}

async function estimateD1DatabaseBytes(): Promise<number> {
  const env = tryGetEnv();
  if (!env?.DB) return 0;

  try {
    const pragmaRow = await dbFirst<{ bytes?: number }>(
      'SELECT (SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) as bytes',
      [],
      env.DB
    );
    if (pragmaRow && typeof pragmaRow.bytes === 'number' && pragmaRow.bytes > 0) {
      return pragmaRow.bytes;
    }
  } catch {
    // Some hosted D1 configurations restrict pragma virtual tables; fall back to table row estimation
  }

  try {
    const counts = await dbFirst<{ total_bytes?: number }>(
      `SELECT
        (SELECT COUNT(*) FROM users) * 512 +
        (SELECT COUNT(*) FROM conversations) * 512 +
        (SELECT COALESCE(SUM(LENGTH(content)), 0) FROM messages) +
        (SELECT COALESCE(SUM(LENGTH(extracted_text)), 0) FROM uploaded_files) +
        (SELECT COALESCE(SUM(size), 0) FROM d1_objects) +
        (SELECT COUNT(*) FROM memories) * 512 +
        4096 as total_bytes`,
      [],
      env.DB
    );
    return Number(counts?.total_bytes || 4096);
  } catch {
    return 4096;
  }
}

export async function getStorageTelemetry(): Promise<StorageTelemetry> {
  const defs: Array<{ key: keyof Pick<StorageTelemetry, 'uploadsBytes' | 'generatedFilesBytes' | 'generatedImagesBytes' | 'generatedVideosBytes' | 'generatedAudioBytes' | 'temporaryBytes' | 'backupsBytes'>; label: string; prefix: string }> = [
    { key: 'uploadsBytes', label: 'Uploads', prefix: STORAGE_PREFIXES.uploads },
    { key: 'generatedFilesBytes', label: 'Generated Files', prefix: STORAGE_PREFIXES.generatedFiles },
    { key: 'generatedImagesBytes', label: 'Generated Images', prefix: STORAGE_PREFIXES.generatedImages },
    { key: 'generatedVideosBytes', label: 'Generated Videos', prefix: STORAGE_PREFIXES.generatedVideos },
    { key: 'generatedAudioBytes', label: 'Generated Audio', prefix: STORAGE_PREFIXES.generatedAudio },
    { key: 'temporaryBytes', label: 'Temporary Files', prefix: STORAGE_PREFIXES.temporary },
    { key: 'backupsBytes', label: 'Database Backups', prefix: STORAGE_PREFIXES.backups },
  ];

  const [prefixStats, databaseBytes] = await Promise.all([
    Promise.all(defs.map(async (d) => ({ def: d, stats: await scanD1PrefixStats(d.prefix) }))),
    estimateD1DatabaseBytes(),
  ]);

  const flatBytes: Record<string, number> = {
    uploadsBytes: 0,
    generatedFilesBytes: 0,
    generatedImagesBytes: 0,
    generatedVideosBytes: 0,
    generatedAudioBytes: 0,
    temporaryBytes: 0,
    backupsBytes: 0,
  };

  const buckets: DirectoryUsage[] = prefixStats.map(({ def, stats }) => {
    flatBytes[def.key] = stats.totalBytes;
    return {
      label: def.label,
      relativePath: `d1://${def.prefix}`,
      fileCount: stats.fileCount,
      totalBytes: stats.totalBytes,
    };
  });

  return {
    totalBytes: buckets.reduce((acc, b) => acc + b.totalBytes, 0) + databaseBytes,
    totalFiles: buckets.reduce((acc, b) => acc + b.fileCount, 0),
    buckets,
    databaseBytes,
    uploadsBytes: flatBytes.uploadsBytes,
    generatedFilesBytes: flatBytes.generatedFilesBytes,
    generatedImagesBytes: flatBytes.generatedImagesBytes,
    generatedVideosBytes: flatBytes.generatedVideosBytes,
    generatedAudioBytes: flatBytes.generatedAudioBytes,
    temporaryBytes: flatBytes.temporaryBytes,
    backupsBytes: flatBytes.backupsBytes,
    lastCheckedAt: new Date().toISOString(),
  };
}

/**
 * Cleans only stale objects inside D1 temporary/ prefix.
 * Permanent uploads, generated assets, and database backups are never deleted.
 */
export async function cleanupExpiredTemporaryFiles(maxAgeMs = 24 * 60 * 60 * 1000): Promise<number> {
  const env = tryGetEnv();
  if (!env?.DB) return 0;

  const bucket = getStorageBucket(env.DB);
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  let cursor: string | undefined;

  do {
    const listed = await bucket.list({ prefix: STORAGE_PREFIXES.temporary, cursor, limit: 1000 });
    const expiredKeys = listed.objects
      .filter((obj) => obj.uploaded.getTime() < cutoff)
      .map((obj) => obj.key);

    if (expiredKeys.length > 0) {
      await bucket.delete(expiredKeys);
      removed += expiredKeys.length;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  if (removed > 0) {
    writeLog('INFO', 'Cleaned expired temporary D1 objects', { removed });
  }
  return removed;
}
