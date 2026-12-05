const SUPPORTED_OCR_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff']);

export interface OcrResult {
  text: string;
  engine: 'tesseract';
  version: string;
  language: string;
  charCount: number;
  lineCount: number;
}

export async function checkTesseractHealth(): Promise<{
  available: boolean;
  version: string | null;
  languages: string[];
  error?: string;
}> {
  return {
    available: false,
    version: null,
    languages: [],
    error: 'Tesseract OCR CLI binary is not available inside Cloudflare Workers runtime.',
  };
}

export async function extractTextWithOcr(
  fileNameOrPath: string,
  _language = 'eng'
): Promise<OcrResult> {
  const lower = (fileNameOrPath || '').toLowerCase();
  const dotIdx = lower.lastIndexOf('.');
  const ext = dotIdx >= 0 ? lower.slice(dotIdx) : '';
  if (!SUPPORTED_OCR_EXTS.has(ext)) {
    throw new Error(`Unsupported image format "${ext || 'unknown'}" for OCR.`);
  }
  throw new Error('OCR_NOT_INSTALLED: Tesseract OCR engine is not available in Cloudflare Workers runtime.');
}
