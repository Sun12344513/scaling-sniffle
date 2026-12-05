import * as XLSX from 'xlsx';
import { getStorageBucket } from '../../backend/runtime/context.ts';

export interface ColumnProfile {
  name: string;
  type: 'number' | 'string' | 'boolean' | 'mixed';
  nonNullCount: number;
  nullCount: number;
  uniqueCount: number;
  min?: number;
  max?: number;
  mean?: number;
  median?: number;
}

export interface DatasetAnalysisResult {
  rowCount: number;
  columnCount: number;
  columns: ColumnProfile[];
  previewRows: Array<Record<string, unknown>>;
  chartSeries?: Array<{ label: string; value: number }>;
}

const textDecoder = new TextDecoder();

function getExtension(name: string): string {
  const clean = (name || '').toLowerCase().trim();
  const idx = clean.lastIndexOf('.');
  return idx >= 0 ? clean.slice(idx) : '';
}

export function loadTabularDatasetFromBytes(
  data: Uint8Array | ArrayBuffer,
  originalName: string
): Array<Record<string, unknown>> {
  const ext = getExtension(originalName);
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);

  if (ext === '.json') {
    const parsed = JSON.parse(textDecoder.decode(bytes));
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
    }
    if (parsed && typeof parsed === 'object') {
      const firstArr = Object.values(parsed as Record<string, unknown>).find((v) => Array.isArray(v));
      if (Array.isArray(firstArr)) {
        return firstArr.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
      }
      return [parsed as Record<string, unknown>];
    }
    return [];
  }

  const workbook = XLSX.read(bytes, { type: 'array' });
  const firstSheet = workbook.SheetNames[0];
  if (!firstSheet) return [];
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets[firstSheet], {
    defval: null,
  });
}

export async function loadTabularDataset(
  storageKeyOrBytes: string | Uint8Array | ArrayBuffer,
  originalName: string
): Promise<Array<Record<string, unknown>>> {
  if (typeof storageKeyOrBytes !== 'string') {
    return loadTabularDatasetFromBytes(storageKeyOrBytes, originalName);
  }
  const bucket = getStorageBucket();
  const obj = await bucket.get(storageKeyOrBytes);
  if (!obj) {
    throw new Error(`Dataset missing from D1 storage (${storageKeyOrBytes}).`);
  }
  const buf = await obj.arrayBuffer();
  return loadTabularDatasetFromBytes(buf, originalName);
}

export function analyzeDataset(
  rawRows: Array<Record<string, unknown>>,
  options?: {
    cleanEmpty?: boolean;
    filterColumn?: string;
    filterQuery?: string;
    sortBy?: string;
    sortDir?: 'asc' | 'desc';
    groupBy?: string;
    valueColumn?: string;
  }
): DatasetAnalysisResult {
  let rows = [...rawRows];

  if (options?.cleanEmpty) {
    rows = rows.filter((r) =>
      Object.values(r).some((v) => v !== null && v !== undefined && String(v).trim() !== '')
    );
  }

  if (options?.filterColumn && options?.filterQuery) {
    const q = options.filterQuery.toLowerCase();
    const col = options.filterColumn;
    rows = rows.filter((r) => String(r[col] ?? '').toLowerCase().includes(q));
  }

  if (options?.sortBy) {
    const col = options.sortBy;
    const dir = options.sortDir === 'desc' ? -1 : 1;
    rows.sort((a, b) => {
      const av = a[col];
      const bv = b[col];
      const an = Number(av);
      const bn = Number(bv);
      if (!Number.isNaN(an) && !Number.isNaN(bn) && av !== '' && bv !== '') {
        return (an - bn) * dir;
      }
      return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
    });
  }

  const colNames = Array.from(
    rows.reduce((set, r) => {
      for (const k of Object.keys(r)) set.add(k);
      return set;
    }, new Set<string>())
  );

  const columns: ColumnProfile[] = colNames.map((name) => {
    const values = rows.map((r) => r[name]);
    const nonNull = values.filter((v) => v !== null && v !== undefined && String(v).trim() !== '');
    const nums = nonNull.map((v) => Number(v)).filter((n) => Number.isFinite(n));
    const uniqueCount = new Set(nonNull.map((v) => String(v))).size;

    let type: ColumnProfile['type'] = 'string';
    if (nonNull.length > 0 && nums.length === nonNull.length) {
      type = 'number';
    } else if (
      nonNull.length > 0 &&
      nonNull.every((v) => typeof v === 'boolean' || v === 'true' || v === 'false')
    ) {
      type = 'boolean';
    } else if (nums.length > 0 && nums.length < nonNull.length) {
      type = 'mixed';
    }

    const profile: ColumnProfile = {
      name,
      type,
      nonNullCount: nonNull.length,
      nullCount: rows.length - nonNull.length,
      uniqueCount,
    };

    if (nums.length > 0 && (type === 'number' || type === 'mixed')) {
      const sorted = [...nums].sort((a, b) => a - b);
      const sum = sorted.reduce((a, b) => a + b, 0);
      const mid = Math.floor(sorted.length / 2);
      const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
      profile.min = sorted[0];
      profile.max = sorted[sorted.length - 1];
      profile.mean = Math.round((sum / sorted.length) * 1000) / 1000;
      profile.median = Math.round(median * 1000) / 1000;
    }

    return profile;
  });

  let chartSeries: Array<{ label: string; value: number }> | undefined;
  const groupCol = options?.groupBy || columns.find((c) => c.type === 'string' && c.uniqueCount <= 25)?.name;
  const valCol = options?.valueColumn || columns.find((c) => c.type === 'number')?.name;

  if (groupCol) {
    const grouped = new Map<string, number>();
    for (const r of rows) {
      const key = String(r[groupCol] ?? 'Unspecified').slice(0, 40);
      const val = valCol ? Number(r[valCol] ?? 0) : 1;
      grouped.set(key, (grouped.get(key) || 0) + (Number.isFinite(val) ? val : 0));
    }
    chartSeries = Array.from(grouped.entries())
      .slice(0, 15)
      .map(([label, value]) => ({ label, value: Math.round(value * 100) / 100 }));
  }

  return {
    rowCount: rows.length,
    columnCount: colNames.length,
    columns,
    previewRows: rows.slice(0, 50),
    chartSeries,
  };
}

export async function runIsolatedPythonAnalysis(options: {
  script: string;
  datasetRows: Array<Record<string, unknown>>;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const blockedPatterns = [
    /\bimport\s+os\b/,
    /\bimport\s+subprocess\b/,
    /\bimport\s+socket\b/,
    /\bimport\s+urllib\b/,
    /\bimport\s+requests\b/,
    /\bimport\s+http\b/,
    /\b__import__\b/,
    /\bopen\s*\(\s*['"]\//,
  ];
  for (const pat of blockedPatterns) {
    if (pat.test(options.script)) {
      throw new Error(
        'SANDBOX_POLICY_VIOLATION: Restricted system, filesystem, or network modules are blocked in the Python sandbox.'
      );
    }
  }

  return {
    stdout: '',
    stderr:
      'Python 3 CLI execution is unavailable inside the Cloudflare Workers isolate. Built-in statistical dataset profiling remains active.',
    exitCode: 1,
  };
}
