import mammoth from 'mammoth';
import { extractText, getDocumentProxy } from 'unpdf';
import * as XLSX from 'xlsx';
import { getStorageBucket } from '../../backend/runtime/context.ts';

export interface ProcessedDocument {
  extractedText: string;
  metadata: {
    format: string;
    lineCount: number;
    wordCount: number;
    charCount: number;
    sheets?: string[];
    pageCount?: number;
  };
}

const TEXT_CODE_EXTS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.csv',
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.java',
  '.kt',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.php',
  '.sql',
  '.xml',
  '.yaml',
  '.yml',
  '.sh',
  '.env',
]);

const textDecoder = new TextDecoder();

function getExtension(name: string): string {
  const clean = (name || '').toLowerCase().trim();
  const idx = clean.lastIndexOf('.');
  return idx >= 0 ? clean.slice(idx) : '';
}

function toUint8Array(data: Uint8Array | ArrayBuffer): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

export async function processUploadedDocumentBytes(
  data: Uint8Array | ArrayBuffer,
  originalName: string
): Promise<ProcessedDocument> {
  const ext = getExtension(originalName);
  const bytes = toUint8Array(data);

  if (ext === '.pdf') {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    try {
      const { totalPages, text } = await extractText(pdf, { mergePages: true });
      const cleanText = String(text || '').trim();
      return {
        extractedText: cleanText,
        metadata: {
          format: 'pdf',
          lineCount: cleanText ? cleanText.split('\n').length : 0,
          wordCount: cleanText ? cleanText.split(/\s+/).filter(Boolean).length : 0,
          charCount: cleanText.length,
          pageCount: typeof totalPages === 'number' ? totalPages : undefined,
        },
      };
    } finally {
      await pdf.cleanup().catch(() => {});
    }
  }

  if (ext === '.docx') {
    const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const res = await mammoth.extractRawText({
      buffer: bytes as unknown as Buffer,
      arrayBuffer,
    } as unknown as Parameters<typeof mammoth.extractRawText>[0]);
    const text = (res.value || '').trim();
    return {
      extractedText: text,
      metadata: {
        format: 'docx',
        lineCount: text ? text.split('\n').length : 0,
        wordCount: text ? text.split(/\s+/).filter(Boolean).length : 0,
        charCount: text.length,
      },
    };
  }

  if (ext === '.xlsx' || ext === '.xls') {
    const workbook = XLSX.read(bytes, { type: 'array' });
    const sections: string[] = [];
    for (const sheetName of workbook.SheetNames) {
      const sheet = workbook.Sheets[sheetName];
      const csv = XLSX.utils.sheet_to_csv(sheet);
      sections.push(`### Sheet: ${sheetName}\n${csv.trim()}`);
    }
    const text = sections.join('\n\n').trim();
    return {
      extractedText: text,
      metadata: {
        format: 'xlsx',
        lineCount: text ? text.split('\n').length : 0,
        wordCount: text ? text.split(/\s+/).filter(Boolean).length : 0,
        charCount: text.length,
        sheets: workbook.SheetNames,
      },
    };
  }

  if (TEXT_CODE_EXTS.has(ext) || ext === '') {
    const text = textDecoder.decode(bytes);
    return {
      extractedText: text,
      metadata: {
        format: ext.replace(/^\./, '') || 'text',
        lineCount: text ? text.split('\n').length : 0,
        wordCount: text ? text.split(/\s+/).filter(Boolean).length : 0,
        charCount: text.length,
      },
    };
  }

  return {
    extractedText: '',
    metadata: {
      format: ext.replace(/^\./, '') || 'binary',
      lineCount: 0,
      wordCount: 0,
      charCount: 0,
    },
  };
}

export async function processUploadedDocument(
  storageKeyOrBytes: string | Uint8Array | ArrayBuffer,
  originalName: string
): Promise<ProcessedDocument> {
  if (typeof storageKeyOrBytes !== 'string') {
    return processUploadedDocumentBytes(storageKeyOrBytes, originalName);
  }
  const bucket = getStorageBucket();
  const obj = await bucket.get(storageKeyOrBytes);
  if (!obj) {
    throw new Error(`Uploaded file missing from D1 storage (${storageKeyOrBytes}).`);
  }
  const buf = await obj.arrayBuffer();
  return processUploadedDocumentBytes(buf, originalName);
}

export function compareDocuments(
  docA: { name: string; text: string },
  docB: { name: string; text: string }
): {
  fileA: string;
  fileB: string;
  linesA: number;
  linesB: number;
  addedLines: string[];
  removedLines: string[];
  unchangedCount: number;
} {
  const linesA = docA.text.split(/\r?\n/);
  const linesB = docB.text.split(/\r?\n/);
  const setA = new Set(linesA);
  const setB = new Set(linesB);

  const addedLines = linesB.filter((l) => l.trim() && !setA.has(l)).slice(0, 100);
  const removedLines = linesA.filter((l) => l.trim() && !setB.has(l)).slice(0, 100);
  const unchangedCount = linesA.filter((l) => setB.has(l)).length;

  return {
    fileA: docA.name,
    fileB: docB.name,
    linesA: linesA.length,
    linesB: linesB.length,
    addedLines,
    removedLines,
    unchangedCount,
  };
}
