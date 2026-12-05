import { Document, HeadingLevel, Packer, Paragraph, TextRun } from 'docx';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
import * as XLSX from 'xlsx';
import { STORAGE_PREFIXES } from '../../backend/config/env.ts';
import { dbRun } from '../../backend/database/db.ts';
import { getStorageBucket } from '../../backend/runtime/context.ts';
import { sanitizeFilename } from '../../backend/security/auth.ts';
import { validatePythonCodeSyntax } from '../text-engine/outputValidator.ts';

export type SupportedGenFormat =
  | 'py'
  | 'js'
  | 'ts'
  | 'html'
  | 'css'
  | 'java'
  | 'kt'
  | 'c'
  | 'cpp'
  | 'php'
  | 'sql'
  | 'sh'
  | 'cmd'
  | 'bat'
  | 'json'
  | 'xml'
  | 'yaml'
  | 'yml'
  | 'txt'
  | 'md'
  | 'pdf'
  | 'docx'
  | 'rtf'
  | 'csv'
  | 'xlsx'
  | 'zip';

export const MIME_BY_FORMAT: Record<SupportedGenFormat, string> = {
  py: 'text/x-python; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  ts: 'text/typescript; charset=utf-8',
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  java: 'text/x-java-source; charset=utf-8',
  kt: 'text/x-kotlin; charset=utf-8',
  c: 'text/x-c; charset=utf-8',
  cpp: 'text/x-c++; charset=utf-8',
  php: 'application/x-httpd-php; charset=utf-8',
  sql: 'application/sql; charset=utf-8',
  sh: 'application/x-sh; charset=utf-8',
  cmd: 'text/plain; charset=utf-8',
  bat: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  yaml: 'application/yaml; charset=utf-8',
  yml: 'application/yaml; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  rtf: 'application/rtf',
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip',
};

const CODE_TEXT_FORMATS = new Set<SupportedGenFormat>([
  'py', 'js', 'ts', 'html', 'css', 'java', 'kt', 'c', 'cpp', 'php', 'sql', 'sh', 'cmd', 'bat', 'json', 'xml', 'yaml', 'yml', 'txt', 'md',
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface GeneratedAssetRecord {
  id: string;
  fileName: string;
  format: SupportedGenFormat;
  mimeType: string;
  sizeBytes: number;
  downloadUrl: string;
  previewUrl: string;
  createdAt: string;
  status: 'generated';
}

export interface ProjectBundleFileInput {
  relativePath: string;
  content: string | Array<Record<string, unknown>>;
  format?: SupportedGenFormat;
}

export interface GeneratedFilePreview {
  id: string;
  fileName: string;
  format: string;
  mimeType: string;
  sizeBytes: number;
  previewKind: 'text' | 'table' | 'archive' | 'pdf' | 'binary';
  textContent?: string;
  sheetPreview?: { sheetName: string; rows: Array<Record<string, unknown>> };
  archiveEntries?: Array<{ path: string; compressedSize: number; uncompressedSize: number; isDir: boolean }>;
  createdAt: string;
}

export function isSupportedGenFormat(fmt: string): fmt is SupportedGenFormat {
  return Object.prototype.hasOwnProperty.call(MIME_BY_FORMAT, fmt.toLowerCase());
}

export function inferFormatFromFileName(fileName: string, fallback: SupportedGenFormat = 'txt'): SupportedGenFormat {
  const clean = (fileName || '').toLowerCase().trim();
  const dotIdx = clean.lastIndexOf('.');
  const ext = dotIdx >= 0 ? clean.slice(dotIdx + 1) : '';
  if (isSupportedGenFormat(ext)) return ext;
  return fallback;
}

export function stripMarkdownCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)\r?\n```\s*$/);
  if (match?.[1] !== undefined) {
    return match[1].trim() + '\n';
  }
  return trimmed;
}

function escapeRtf(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/[^\x00-\x7F]/g, (ch) => `\\u${ch.charCodeAt(0)}?`);
}

function buildRtfDocument(title: string, body: string): string {
  const lines = body.split(/\r?\n/);
  const rtfLines = [
    '{\\rtf1\\ansi\\deff0',
    '{\\fonttbl{\\f0 Arial;}{\\f1 Courier New;}}',
    `\\fs28\\b ${escapeRtf(title)}\\b0\\par\\par`,
    ...lines.map((line) => `\\fs22 ${escapeRtf(line)}\\par`),
    '}',
  ];
  return rtfLines.join('\n');
}

function sanitizePdfText(raw: string): string {
  return raw
    .replace(/\t/g, '  ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7E\xA0-\xFF\u2022]/g, ' ');
}

function wrapTextLines(text: string, font: PDFFont, fontSize: number, maxWidth: number): string[] {
  const sanitized = sanitizePdfText(text);
  const words = sanitized.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];

  const wrapped: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
      current = candidate;
    } else {
      if (current) {
        wrapped.push(current);
      }
      if (font.widthOfTextAtSize(word, fontSize) <= maxWidth) {
        current = word;
      } else {
        let slice = '';
        for (const ch of word) {
          const next = slice + ch;
          if (font.widthOfTextAtSize(next, fontSize) > maxWidth && slice) {
            wrapped.push(slice);
            slice = ch;
          } else {
            slice = next;
          }
        }
        current = slice;
      }
    }
  }
  if (current) {
    wrapped.push(current);
  }
  return wrapped;
}

async function renderFormattedPdfBytes(title: string, text: string): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(sanitizePdfText(title));
  pdfDoc.setProducer('MoonPro');

  const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = 595.28; // A4
  const pageHeight = 841.89;
  const margin = 50;
  const maxWidth = pageWidth - margin * 2;

  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let cursorY = pageHeight - margin;

  const ensureSpace = (neededHeight: number) => {
    if (cursorY - neededHeight < margin) {
      page = pdfDoc.addPage([pageWidth, pageHeight]);
      cursorY = pageHeight - margin;
    }
  };

  const drawParagraph = (
    content: string,
    opts: {
      font: PDFFont;
      size: number;
      color: ReturnType<typeof rgb>;
      lineHeight: number;
      indent?: number;
      spaceAfter?: number;
    }
  ) => {
    const indent = opts.indent ?? 0;
    const lines = wrapTextLines(content, opts.font, opts.size, maxWidth - indent);
    for (const line of lines) {
      ensureSpace(opts.lineHeight);
      if (line) {
        page.drawText(line, {
          x: margin + indent,
          y: cursorY - opts.size,
          size: opts.size,
          font: opts.font,
          color: opts.color,
        });
      }
      cursorY -= opts.lineHeight;
    }
    if (opts.spaceAfter) {
      cursorY -= opts.spaceAfter;
    }
  };

  drawParagraph(title, {
    font: boldFont,
    size: 18,
    color: rgb(0.067, 0.094, 0.153),
    lineHeight: 24,
    spaceAfter: 6,
  });

  ensureSpace(12);
  page.drawLine({
    start: { x: margin, y: cursorY },
    end: { x: pageWidth - margin, y: cursorY },
    thickness: 0.75,
    color: rgb(0.796, 0.835, 0.882),
  });
  cursorY -= 14;

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      cursorY -= 8;
      continue;
    }
    if (line.startsWith('### ')) {
      cursorY -= 4;
      drawParagraph(line.slice(4), {
        font: boldFont,
        size: 12,
        color: rgb(0.118, 0.227, 0.541),
        lineHeight: 16,
        spaceAfter: 3,
      });
    } else if (line.startsWith('## ')) {
      cursorY -= 6;
      drawParagraph(line.slice(3), {
        font: boldFont,
        size: 13.5,
        color: rgb(0.059, 0.09, 0.165),
        lineHeight: 18,
        spaceAfter: 4,
      });
    } else if (line.startsWith('# ')) {
      cursorY -= 8;
      drawParagraph(line.slice(2), {
        font: boldFont,
        size: 15,
        color: rgb(0.059, 0.09, 0.165),
        lineHeight: 20,
        spaceAfter: 5,
      });
    } else if (/^[-*]\s+/.test(line)) {
      drawParagraph(`•  ${line.replace(/^[-*]\s+/, '')}`, {
        font: regularFont,
        size: 10.5,
        color: rgb(0.122, 0.161, 0.216),
        lineHeight: 14.5,
        indent: 12,
        spaceAfter: 2,
      });
    } else {
      drawParagraph(line, {
        font: regularFont,
        size: 10.5,
        color: rgb(0.122, 0.161, 0.216),
        lineHeight: 15,
        spaceAfter: 2,
      });
    }
  }

  return await pdfDoc.save();
}

export function validateGeneratedBytes(
  format: SupportedGenFormat,
  bytes: Uint8Array,
  rawText?: string
): void {
  if (!bytes || bytes.byteLength === 0) {
    throw new Error(`Generated ${format.toUpperCase()} file is empty.`);
  }

  if (format === 'json' && rawText !== undefined) {
    JSON.parse(rawText);
  } else if (format === 'html' && rawText !== undefined) {
    if (!/<[a-z][\s\S]*>/i.test(rawText)) {
      throw new Error('Generated HTML content is missing valid markup tags.');
    }
  } else if (format === 'pdf') {
    const header = textDecoder.decode(bytes.subarray(0, 4));
    if (header !== '%PDF') {
      throw new Error('Generated PDF failed binary header validation.');
    }
  } else if ((format === 'docx' || format === 'xlsx' || format === 'zip') && bytes.byteLength < 4) {
    throw new Error(`Generated ${format.toUpperCase()} archive failed validation.`);
  } else if (format === 'py') {
    const source = rawText ?? textDecoder.decode(bytes);
    const pyIssues = validatePythonCodeSyntax(source);
    if (pyIssues.length > 0) {
      throw new Error(`Generated Python file contains a syntax error: ${pyIssues[0].slice(0, 220)}`);
    }
  }
}

async function buildFormattedBytes(
  cleanBase: string,
  fmt: SupportedGenFormat,
  content: string | Array<Record<string, unknown>>
): Promise<{ bytes: Uint8Array; rawText?: string }> {
  if (fmt === 'pdf') {
    const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    const bytes = await renderFormattedPdfBytes(cleanBase, text);
    return { bytes, rawText: text };
  }

  if (fmt === 'docx') {
    const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    const paragraphs = text.split(/\r?\n/).map((line) => {
      if (line.startsWith('# ')) {
        return new Paragraph({ text: line.slice(2), heading: HeadingLevel.HEADING_1 });
      }
      if (line.startsWith('## ')) {
        return new Paragraph({ text: line.slice(3), heading: HeadingLevel.HEADING_2 });
      }
      if (line.startsWith('### ')) {
        return new Paragraph({ text: line.slice(4), heading: HeadingLevel.HEADING_3 });
      }
      return new Paragraph({ children: [new TextRun(line)] });
    });
    const doc = new Document({
      sections: [{ children: paragraphs }],
    });
    const bytes = new Uint8Array(await Packer.toArrayBuffer(doc));
    return { bytes, rawText: text };
  }

  if (fmt === 'rtf') {
    const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    const rtf = buildRtfDocument(cleanBase, text);
    return { bytes: textEncoder.encode(rtf), rawText: text };
  }

  if (fmt === 'xlsx') {
    const rows = Array.isArray(content)
      ? content
      : String(content)
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line, idx) => ({ Row: idx + 1, Value: line }));
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows);
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer | Uint8Array;
    return { bytes: out instanceof Uint8Array ? out : new Uint8Array(out) };
  }

  if (fmt === 'csv') {
    if (Array.isArray(content)) {
      const ws = XLSX.utils.json_to_sheet(content);
      const csv = XLSX.utils.sheet_to_csv(ws);
      return { bytes: textEncoder.encode(csv), rawText: csv };
    }
    const clean = stripMarkdownCodeFence(String(content));
    return { bytes: textEncoder.encode(clean), rawText: clean };
  }

  if (fmt === 'zip') {
    const zip = new JSZip();
    if (typeof content === 'string') {
      zip.file(`${cleanBase}.txt`, content);
    } else if (Array.isArray(content)) {
      zip.file(`${cleanBase}.json`, JSON.stringify(content, null, 2));
    }
    const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    return { bytes };
  }

  if (fmt === 'json') {
    const raw =
      typeof content === 'string' ? stripMarkdownCodeFence(content) : JSON.stringify(content, null, 2);
    const parsed = JSON.parse(raw);
    const pretty = JSON.stringify(parsed, null, 2) + '\n';
    return { bytes: textEncoder.encode(pretty), rawText: pretty };
  }

  let text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  if (CODE_TEXT_FORMATS.has(fmt) && fmt !== 'md' && fmt !== 'txt') {
    text = stripMarkdownCodeFence(text);
  }
  if (fmt === 'cmd' || fmt === 'bat') {
    text = text.replace(/\r?\n/g, '\r\n');
  }
  return { bytes: textEncoder.encode(text), rawText: text };
}

async function registerGeneratedAsset(options: {
  assetId: string;
  userId: string;
  conversationId?: string | null;
  finalName: string;
  format: SupportedGenFormat;
  storageKey: string;
  sizeBytes: number;
  metadata?: Record<string, unknown>;
}): Promise<GeneratedAssetRecord> {
  const createdAt = new Date().toISOString();
  await dbRun(
    `INSERT INTO generated_assets (id, user_id, conversation_id, asset_type, file_name, format, storage_path, mime_type, size_bytes, metadata_json, created_at)
     VALUES (?, ?, ?, 'file', ?, ?, ?, ?, ?, ?, datetime('now'))`,
    [
      options.assetId,
      options.userId,
      options.conversationId || null,
      options.finalName,
      options.format,
      options.storageKey,
      MIME_BY_FORMAT[options.format],
      options.sizeBytes,
      JSON.stringify(options.metadata || {}),
    ]
  );

  return {
    id: options.assetId,
    fileName: options.finalName,
    format: options.format,
    mimeType: MIME_BY_FORMAT[options.format],
    sizeBytes: options.sizeBytes,
    downloadUrl: `/api/files/generated/${options.assetId}/download`,
    previewUrl: `/api/files/generated/${options.assetId}/preview`,
    createdAt,
    status: 'generated',
  };
}

export async function generateDownloadableFile(options: {
  userId: string;
  conversationId?: string | null;
  fileName: string;
  format: SupportedGenFormat;
  content: string | Array<Record<string, unknown>>;
}): Promise<GeneratedAssetRecord> {
  const fmt = options.format.toLowerCase() as SupportedGenFormat;
  if (!isSupportedGenFormat(fmt)) {
    throw new Error(`Unsupported file generation format: ${options.format}`);
  }

  const cleanBase = sanitizeFilename(options.fileName).replace(/\.[^.]+$/, '') || 'moonpro-output';
  const finalName = `${cleanBase}.${fmt}`;
  const assetId = crypto.randomUUID();
  const storageKey = `${STORAGE_PREFIXES.generatedFiles}${assetId}_${finalName}`;

  const { bytes, rawText } = await buildFormattedBytes(cleanBase, fmt, options.content);
  validateGeneratedBytes(fmt, bytes, rawText);

  const bucket = getStorageBucket();
  await bucket.put(storageKey, bytes, {
    httpMetadata: { contentType: MIME_BY_FORMAT[fmt] },
  });

  try {
    return await registerGeneratedAsset({
      assetId,
      userId: options.userId,
      conversationId: options.conversationId,
      finalName,
      format: fmt,
      storageKey,
      sizeBytes: bytes.byteLength,
    });
  } catch (err) {
    await bucket.delete(storageKey).catch(() => {});
    throw err;
  }
}

function sanitizeRelativeBundlePath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized
    .split('/')
    .map((p) => p.trim())
    .filter((p) => p && p !== '.' && p !== '..')
    .map((p) => sanitizeFilename(p));
  if (parts.length === 0) {
    throw new Error(`Invalid project file path "${rawPath}".`);
  }
  return parts.join('/');
}

export async function generateProjectBundle(options: {
  userId: string;
  conversationId?: string | null;
  projectName: string;
  files: ProjectBundleFileInput[];
}): Promise<{ files: GeneratedAssetRecord[]; archive: GeneratedAssetRecord }> {
  if (!Array.isArray(options.files) || options.files.length === 0) {
    throw new Error('At least one project file is required.');
  }

  const cleanProject =
    sanitizeFilename(options.projectName || 'moonpro-project')
      .replace(/\.zip$/i, '')
      .replace(/\s+/g, '-') || 'moonpro-project';

  const bucket = getStorageBucket();
  const zip = new JSZip();
  const createdFiles: GeneratedAssetRecord[] = [];
  const createdKeys: string[] = [];
  const bundleFolder = zip.folder(cleanProject)!;

  try {
    for (const item of options.files) {
      const relPath = sanitizeRelativeBundlePath(item.relativePath);
      const baseName = relPath.split('/').pop() || relPath;
      const fmt = item.format || inferFormatFromFileName(baseName, 'txt');
      const cleanBase = baseName.replace(/\.[^.]+$/, '') || 'file';
      const finalName = `${cleanBase}.${fmt}`;
      const assetId = crypto.randomUUID();
      const storageKey = `${STORAGE_PREFIXES.generatedFiles}${assetId}_${finalName}`;

      const { bytes, rawText } = await buildFormattedBytes(cleanBase, fmt, item.content);
      validateGeneratedBytes(fmt, bytes, rawText);

      await bucket.put(storageKey, bytes, {
        httpMetadata: { contentType: MIME_BY_FORMAT[fmt] },
      });
      createdKeys.push(storageKey);

      bundleFolder.file(relPath, bytes);

      const record = await registerGeneratedAsset({
        assetId,
        userId: options.userId,
        conversationId: options.conversationId,
        finalName,
        format: fmt,
        storageKey,
        sizeBytes: bytes.byteLength,
        metadata: { projectBundle: cleanProject, relativePath: relPath },
      });
      createdFiles.push(record);
    }

    const zipId = crypto.randomUUID();
    const zipName = `${cleanProject}.zip`;
    const zipKey = `${STORAGE_PREFIXES.generatedFiles}${zipId}_${zipName}`;
    const zipBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    validateGeneratedBytes('zip', zipBytes);

    await bucket.put(zipKey, zipBytes, {
      httpMetadata: { contentType: MIME_BY_FORMAT.zip },
    });
    createdKeys.push(zipKey);

    const archive = await registerGeneratedAsset({
      assetId: zipId,
      userId: options.userId,
      conversationId: options.conversationId,
      finalName: zipName,
      format: 'zip',
      storageKey: zipKey,
      sizeBytes: zipBytes.byteLength,
      metadata: {
        bundledFiles: createdFiles.map((f) => f.fileName),
        fileCount: createdFiles.length,
      },
    });

    return { files: createdFiles, archive };
  } catch (err) {
    for (const key of createdKeys) {
      await bucket.delete(key).catch(() => {});
    }
    for (const rec of createdFiles) {
      await dbRun('DELETE FROM generated_assets WHERE id = ?', [rec.id]).catch(() => {});
    }
    throw err;
  }
}

export async function buildGeneratedFilePreview(row: {
  id: string;
  file_name: string;
  format: string;
  mime_type: string;
  size_bytes: number;
  storage_path: string;
  created_at: string;
}): Promise<GeneratedFilePreview> {
  const fmt = String(row.format).toLowerCase();
  const storageKey = String(row.storage_path);
  const bucket = getStorageBucket();
  const obj = await bucket.get(storageKey);
  if (!obj) {
    throw new Error('Generated file artifact is missing from D1 storage.');
  }
  const arrayBuffer = await obj.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);

  if (fmt === 'zip') {
    const zip = await JSZip.loadAsync(bytes);
    const archiveEntries: GeneratedFilePreview['archiveEntries'] = [];
    zip.forEach((relPath, entry) => {
      const data = entry as JSZip.JSZipObject & { _data?: { compressedSize?: number; uncompressedSize?: number } };
      archiveEntries.push({
        path: relPath,
        isDir: entry.dir,
        compressedSize: data._data?.compressedSize ?? 0,
        uncompressedSize: data._data?.uncompressedSize ?? 0,
      });
    });
    return {
      id: String(row.id),
      fileName: String(row.file_name),
      format: fmt,
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      previewKind: 'archive',
      archiveEntries,
      createdAt: String(row.created_at),
    };
  }

  if (fmt === 'xlsx') {
    const wb = XLSX.read(bytes, { type: 'array' });
    const firstSheet = wb.SheetNames[0] || 'Sheet1';
    const rows = firstSheet ? XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[firstSheet]).slice(0, 50) : [];
    return {
      id: String(row.id),
      fileName: String(row.file_name),
      format: fmt,
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      previewKind: 'table',
      sheetPreview: { sheetName: firstSheet, rows },
      createdAt: String(row.created_at),
    };
  }

  if (fmt === 'pdf') {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    let textContent = '';
    try {
      const parsed = await extractText(pdf, { mergePages: true });
      textContent = String(parsed?.text || '').trim().slice(0, 20000);
    } finally {
      await pdf.cleanup().catch(() => {});
    }
    return {
      id: String(row.id),
      fileName: String(row.file_name),
      format: fmt,
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      previewKind: 'pdf',
      textContent: textContent || '(PDF contains no selectable text)',
      createdAt: String(row.created_at),
    };
  }

  if (fmt === 'docx') {
    const extracted = await mammoth.extractRawText({
      buffer: bytes as unknown as Buffer,
      arrayBuffer,
    } as unknown as Parameters<typeof mammoth.extractRawText>[0]);
    return {
      id: String(row.id),
      fileName: String(row.file_name),
      format: fmt,
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      previewKind: 'text',
      textContent: (extracted.value || '').trim().slice(0, 20000),
      createdAt: String(row.created_at),
    };
  }

  if (isSupportedGenFormat(fmt) && (CODE_TEXT_FORMATS.has(fmt) || fmt === 'csv' || fmt === 'rtf')) {
    return {
      id: String(row.id),
      fileName: String(row.file_name),
      format: fmt,
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      previewKind: 'text',
      textContent: textDecoder.decode(bytes).slice(0, 30000),
      createdAt: String(row.created_at),
    };
  }

  return {
    id: String(row.id),
    fileName: String(row.file_name),
    format: fmt,
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    previewKind: 'binary',
    createdAt: String(row.created_at),
  };
}
