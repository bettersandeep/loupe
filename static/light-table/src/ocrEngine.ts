import type { CopyBlock, ProofAttachment } from './types';
import { loadImage } from './pixelDiff';

/** OCR lines below this Tesseract confidence (0..100) are noise, not copy. */
export const OCR_MIN_CONFIDENCE = 35;

// Same-origin assets copied into dist/ocr/ and dist-playground/ocr/ by ocrAssetsPlugin.ts.
// Tesseract never fetches anything else: no CDN fallback, no IndexedDB cache.
const OCR_WORKER_PATH = './ocr/worker.min.js';
const OCR_CORE_PATH = './ocr';
const OCR_LANG_PATH = './ocr';

const RASTER_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export interface OcrLine {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

export interface LocalOcrResult {
  blocks: CopyBlock[];
  engine: 'local-wasm-ocr';
  wordCount: number;
}

/** Minimal shape of the Tesseract page result that this file reads. */
interface OcrPage {
  lines?: OcrLine[] | null;
  blocks?: Array<{ paragraphs?: Array<{ lines?: OcrLine[] | null }> | null }> | null;
}

function clampPct(value: number): number {
  return Number(Math.max(0, Math.min(100, value)).toFixed(1));
}

/**
 * Converts Tesseract line boxes (image pixels) into copy blocks positioned in % of the image.
 * The block sits at the line center. fontSize is the line box height in image pixels.
 */
export function normalizeOcrLinesToCopyBlocks(
  lines: OcrLine[],
  imgWidth: number,
  imgHeight: number
): CopyBlock[] {
  if (!(imgWidth > 0) || !(imgHeight > 0)) return [];

  const blocks: CopyBlock[] = [];
  for (const line of lines) {
    const text = String(line?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    // `!(x >= min)` also drops a NaN or missing confidence.
    if (!(Number(line.confidence) >= OCR_MIN_CONFIDENCE)) continue;

    const { x0, y0, x1, y1 } = line.bbox;
    const centerX = (x0 + x1) / 2;
    const centerY = (y0 + y1) / 2;
    blocks.push({
      text,
      xPct: clampPct((centerX / imgWidth) * 100),
      yPct: clampPct((centerY / imgHeight) * 100),
      fontSize: Math.max(1, Math.round(Math.abs(y1 - y0)))
    });
  }
  return blocks;
}

/** Flattens blocks > paragraphs > lines (Tesseract.js 6+), or reads the older flat `lines` list. */
function collectOcrLines(page: OcrPage): OcrLine[] {
  if (Array.isArray(page.lines)) return page.lines;
  const lines: OcrLine[] = [];
  for (const block of page.blocks || []) {
    for (const paragraph of block.paragraphs || []) {
      for (const line of paragraph.lines || []) {
        lines.push(line);
      }
    }
  }
  return lines;
}

function resolveSameOriginPath(relativePath: string): string {
  // The worker runs from ./ocr/, so it needs absolute paths to find the core and language files.
  return new URL(relativePath, document.baseURI).href;
}

/**
 * Reads the text of a flat raster proof fully in the browser with the bundled Tesseract WASM build.
 * The image never leaves the page. The worker is always terminated, also on error.
 */
export async function runLocalRasterOcr(
  imageDataUri: string,
  { onProgress }: { onProgress?: (pct: number, status: string) => void } = {}
): Promise<LocalOcrResult> {
  const { createWorker } = await import('tesseract.js');

  let worker: Awaited<ReturnType<typeof createWorker>> | null = null;
  try {
    worker = await createWorker('eng', 1, {
      workerPath: resolveSameOriginPath(OCR_WORKER_PATH),
      corePath: resolveSameOriginPath(OCR_CORE_PATH),
      langPath: resolveSameOriginPath(OCR_LANG_PATH),
      // Load the worker file directly (same origin) instead of from a blob: URL, which Jira's CSP can block.
      workerBlobURL: false,
      cacheMethod: 'none',
      gzip: true,
      logger: (message: { status: string; progress: number }) => {
        if (onProgress && typeof message.progress === 'number') {
          onProgress(Math.round(message.progress * 100), message.status);
        }
      }
    });

    const [recognized, img] = await Promise.all([
      worker.recognize(imageDataUri, {}, { blocks: true }),
      loadImage(imageDataUri)
    ]);
    const lines = collectOcrLines(recognized.data as unknown as OcrPage);
    const blocks = normalizeOcrLinesToCopyBlocks(lines, img.naturalWidth, img.naturalHeight);

    let wordCount = 0;
    for (const block of blocks) {
      wordCount += block.text.split(' ').length;
    }
    return { blocks, engine: 'local-wasm-ocr', wordCount };
  } finally {
    if (worker) {
      await worker.terminate();
    }
  }
}

/** True for flat raster images (PNG, JPEG, WebP, GIF). PDFs have their own text layer engine. */
export function isRasterAttachment(att?: ProofAttachment | null): boolean {
  if (!att) return false;
  const mime = (att.mimeType || '').toLowerCase();
  if (att.kind === 'pdf' || mime === 'application/pdf') return false;
  if (RASTER_MIME_TYPES.has(mime)) return true;
  return /\.(png|jpe?g|webp|gif)$/i.test(att.filename || '');
}
