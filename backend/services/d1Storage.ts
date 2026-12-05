import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { ensureDatabaseSchema } from '../database/db.ts';

/**
 * 256 KB per D1 BLOB chunk stays well under Cloudflare D1's 2 MB max row/BLOB limit
 * even when serialized over the remote HTTP wire protocol, while supporting
 * multi-megabyte uploads, generated documents, ZIP bundles, and backups.
 */
export const D1_OBJECT_CHUNK_BYTES = 256 * 1024;

export interface StoredObjectHttpMetadata {
  contentType?: string;
}

export interface StoredObjectMetadata {
  key: string;
  size: number;
  etag: string;
  uploaded: Date;
  httpMetadata?: StoredObjectHttpMetadata;
  customMetadata?: Record<string, string>;
}

export interface StoredObjectBody extends StoredObjectMetadata {
  body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

export interface StoredObjectListOptions {
  prefix?: string;
  cursor?: string;
  limit?: number;
}

export interface StoredObjectListResult {
  objects: StoredObjectMetadata[];
  truncated: boolean;
  cursor?: string;
}

export type StoredObjectPutValue =
  | ReadableStream<Uint8Array>
  | ArrayBuffer
  | ArrayBufferView
  | string
  | Blob
  | null;

export interface StoredObjectPutOptions {
  httpMetadata?: StoredObjectHttpMetadata;
  customMetadata?: Record<string, string>;
}

export interface ObjectStorageBucket {
  put(key: string, value: StoredObjectPutValue, options?: StoredObjectPutOptions): Promise<StoredObjectMetadata>;
  head(key: string): Promise<StoredObjectMetadata | null>;
  get(key: string): Promise<StoredObjectBody | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: StoredObjectListOptions): Promise<StoredObjectListResult>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Normalizes BLOB values returned from Cloudflare D1 across local Miniflare
 * (ArrayBuffer / Uint8Array) and remote D1 HTTP API (number[]).
 */
export function normalizeD1BlobToUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) {
    return raw;
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    return Uint8Array.from(raw as number[]);
  }
  if (typeof raw === 'string') {
    return textEncoder.encode(raw);
  }
  return new Uint8Array(0);
}

async function putValueToBytes(value: StoredObjectPutValue): Promise<Uint8Array> {
  if (value === null || value === undefined) {
    return new Uint8Array(0);
  }
  if (typeof value === 'string') {
    return textEncoder.encode(value);
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === 'object' && 'arrayBuffer' in value && typeof value.arrayBuffer === 'function') {
    return new Uint8Array(await value.arrayBuffer());
  }
  if (typeof value === 'object' && 'getReader' in value && typeof value.getReader === 'function') {
    const reader = (value as ReadableStream<Uint8Array>).getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      if (chunk) {
        parts.push(chunk);
        total += chunk.byteLength;
      }
    }
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      combined.set(part, offset);
      offset += part.byteLength;
    }
    return combined;
  }
  throw new Error('Unsupported object value type for D1 storage.');
}

async function computeEtagHex(bytes: Uint8Array): Promise<string> {
  const digestInput =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes.buffer as ArrayBuffer)
      : bytes.slice().buffer;
  const digest = await crypto.subtle.digest('SHA-256', digestInput);
  return Array.from(new Uint8Array(digest))
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function parseUploadedDate(raw: unknown): Date {
  const s = String(raw || '').trim();
  if (!s) return new Date(0);
  // Handle SQLite datetime('now') format ("YYYY-MM-DD HH:MM:SS") cleanly as UTC
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)
    ? `${s.replace(' ', 'T')}Z`
    : s;
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? new Date(0) : d;
}

function escapeSqlLikePattern(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function mapObjectRow(row: Record<string, unknown>): StoredObjectMetadata {
  let customMetadata: Record<string, string> = {};
  try {
    const parsed = JSON.parse(String(row.custom_metadata || '{}'));
    if (parsed && typeof parsed === 'object') {
      customMetadata = parsed as Record<string, string>;
    }
  } catch {
    customMetadata = {};
  }

  return {
    key: String(row.key),
    size: Number(row.size || 0),
    etag: String(row.etag || ''),
    uploaded: parseUploadedDate(row.uploaded_at),
    httpMetadata: {
      contentType: String(row.content_type || 'application/octet-stream'),
    },
    customMetadata,
  };
}

export function createD1StorageBucket(explicitDb?: D1Database): ObjectStorageBucket {
  return {
    async put(
      key: string,
      value: StoredObjectPutValue,
      options?: StoredObjectPutOptions
    ): Promise<StoredObjectMetadata> {
      const db = await ensureDatabaseSchema(explicitDb);
      const bytes = await putValueToBytes(value);
      const etag = await computeEtagHex(bytes);
      const contentType = options?.httpMetadata?.contentType || 'application/octet-stream';
      const customMetadata = options?.customMetadata || {};
      const customMetadataJson = JSON.stringify(customMetadata);
      const uploadedAt = new Date().toISOString();

      await db.batch([
        db
          .prepare(
            `INSERT INTO d1_objects (key, size, content_type, custom_metadata, etag, uploaded_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET
               size = excluded.size,
               content_type = excluded.content_type,
               custom_metadata = excluded.custom_metadata,
               etag = excluded.etag,
               uploaded_at = excluded.uploaded_at`
          )
          .bind(key, bytes.byteLength, contentType, customMetadataJson, etag, uploadedAt),
        db.prepare('DELETE FROM d1_object_chunks WHERE object_key = ?').bind(key),
      ]);

      if (bytes.byteLength > 0) {
        const CHUNKS_PER_BATCH = 8;
        let batch: D1PreparedStatement[] = [];
        let chunkIndex = 0;

        for (let offset = 0; offset < bytes.byteLength; offset += D1_OBJECT_CHUNK_BYTES) {
          const end = Math.min(bytes.byteLength, offset + D1_OBJECT_CHUNK_BYTES);
          // Copy slice to a cleanly bounded Uint8Array so byteOffset === 0 across D1 drivers
          const slice = bytes.slice(offset, end);
          batch.push(
            db
              .prepare('INSERT INTO d1_object_chunks (object_key, chunk_index, data) VALUES (?, ?, ?)')
              .bind(key, chunkIndex, slice)
          );
          chunkIndex += 1;

          if (batch.length >= CHUNKS_PER_BATCH) {
            await db.batch(batch);
            batch = [];
          }
        }

        if (batch.length > 0) {
          await db.batch(batch);
        }
      }

      return {
        key,
        size: bytes.byteLength,
        etag,
        uploaded: new Date(uploadedAt),
        httpMetadata: { contentType },
        customMetadata,
      };
    },

    async head(key: string): Promise<StoredObjectMetadata | null> {
      const db = await ensureDatabaseSchema(explicitDb);
      const row = await db
        .prepare('SELECT key, size, content_type, custom_metadata, etag, uploaded_at FROM d1_objects WHERE key = ?')
        .bind(key)
        .first<Record<string, unknown>>();
      if (!row) return null;
      return mapObjectRow(row);
    },

    async get(key: string): Promise<StoredObjectBody | null> {
      const db = await ensureDatabaseSchema(explicitDb);
      const metaRow = await db
        .prepare('SELECT key, size, content_type, custom_metadata, etag, uploaded_at FROM d1_objects WHERE key = ?')
        .bind(key)
        .first<Record<string, unknown>>();
      if (!metaRow) return null;

      const meta = mapObjectRow(metaRow);
      const chunks: Uint8Array[] = [];
      let totalLoaded = 0;
      let startIndex = 0;
      const PAGE_CHUNKS = 16;

      while (true) {
        const res = await db
          .prepare(
            `SELECT chunk_index, data
             FROM d1_object_chunks
             WHERE object_key = ? AND chunk_index >= ? AND chunk_index < ?
             ORDER BY chunk_index ASC`
          )
          .bind(key, startIndex, startIndex + PAGE_CHUNKS)
          .all<{ chunk_index: number; data: unknown }>();
        const rows = res.results ?? [];
        if (rows.length === 0) break;

        for (const r of rows) {
          const part = normalizeD1BlobToUint8Array(r.data);
          chunks.push(part);
          totalLoaded += part.byteLength;
        }
        if (rows.length < PAGE_CHUNKS) break;
        startIndex += PAGE_CHUNKS;
      }

      const combined = new Uint8Array(totalLoaded);
      let writeOffset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, writeOffset);
        writeOffset += chunk.byteLength;
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (combined.byteLength > 0) {
            controller.enqueue(combined);
          }
          controller.close();
        },
      });

      return {
        ...meta,
        body: stream,
        async arrayBuffer() {
          return combined.slice().buffer;
        },
        async text() {
          return textDecoder.decode(combined);
        },
        async json<T = unknown>() {
          return JSON.parse(textDecoder.decode(combined)) as T;
        },
      };
    },

    async delete(keys: string | string[]): Promise<void> {
      const list = Array.isArray(keys) ? keys : [keys];
      const uniqueKeys = Array.from(new Set(list.filter((k) => typeof k === 'string' && k.length > 0)));
      if (uniqueKeys.length === 0) return;

      const db = await ensureDatabaseSchema(explicitDb);
      const BATCH_KEYS = 25;
      for (let i = 0; i < uniqueKeys.length; i += BATCH_KEYS) {
        const slice = uniqueKeys.slice(i, i + BATCH_KEYS);
        const placeholders = slice.map(() => '?').join(', ');
        await db.batch([
          db.prepare(`DELETE FROM d1_object_chunks WHERE object_key IN (${placeholders})`).bind(...slice),
          db.prepare(`DELETE FROM d1_objects WHERE key IN (${placeholders})`).bind(...slice),
        ]);
      }
    },

    async list(options?: StoredObjectListOptions): Promise<StoredObjectListResult> {
      const db = await ensureDatabaseSchema(explicitDb);
      const prefix = options?.prefix || '';
      const cursor = options?.cursor;
      const limit = Math.min(1000, Math.max(1, Number(options?.limit ?? 1000)));

      const conditions: string[] = [];
      const params: unknown[] = [];

      if (prefix) {
        conditions.push("key LIKE ? ESCAPE '\\'");
        params.push(`${escapeSqlLikePattern(prefix)}%`);
      }
      if (cursor) {
        conditions.push('key > ?');
        params.push(cursor);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const sql = `
        SELECT key, size, content_type, custom_metadata, etag, uploaded_at
        FROM d1_objects
        ${whereClause}
        ORDER BY key ASC
        LIMIT ?
      `;
      params.push(limit + 1);

      const res = await db
        .prepare(sql)
        .bind(...params)
        .all<Record<string, unknown>>();
      const rawRows = res.results ?? [];
      const truncated = rawRows.length > limit;
      const pageRows = truncated ? rawRows.slice(0, limit) : rawRows;
      const objects = pageRows.map(mapObjectRow);

      return {
        objects,
        truncated,
        cursor: truncated && objects.length > 0 ? objects[objects.length - 1].key : undefined,
      };
    },
  };
}
