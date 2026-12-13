import { GlobalWorkerOptions, PDFWorker, Util, getDocument } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { CopyBlock } from './types';

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// How long a Web Worker gets to boot and post pdf.js's "ready" message before we give up on it.
const WORKER_BOOT_TIMEOUT_MS = 10000;
const MAX_RENDER_DIM = 2400;
const MAX_RENDER_PIXELS = 4_000_000;

/**
 * Starts the pdf.js Web Worker and resolves once it posts its "ready" message.
 * Rejects if the browser refuses the Worker (Jira's iframe CSP may block `worker-src`),
 * if the worker script errors, or if it never answers.
 */
function bootWebWorker(): Promise<Worker> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(pdfWorkerUrl, { type: 'module' });
    const cleanup = () => {
      clearTimeout(timer);
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      worker.removeEventListener('messageerror', onMessageError);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.data?.action !== 'ready') return;
      cleanup();
      resolve(worker);
    };
    const fail = (reason: string) => {
      cleanup();
      worker.terminate();
      reject(new Error(reason));
    };
    const onError = () => fail('pdf.js worker failed to load');
    const onMessageError = () => fail('pdf.js worker message error');
    const timer = setTimeout(() => fail('pdf.js worker did not start in time'), WORKER_BOOT_TIMEOUT_MS);
    worker.addEventListener('error', onError);
    worker.addEventListener('messageerror', onMessageError);
    worker.addEventListener('message', onMessage);
  });
}

let pdfWorkerPromise: Promise<PDFWorker | undefined> | null = null;
let forceMainThreadFallback = false;

async function loadMainThreadFallback(err?: unknown): Promise<undefined> {
  if (err) {
    console.warn('[pdfEngine] Web Worker unavailable, parsing PDFs on the main thread:', err);
  }
  try {
    (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = await import(
      'pdfjs-dist/build/pdf.worker.min.mjs'
    );
    // undefined = let getDocument create its own (fake, main-thread) worker per document.
    return undefined;
  } catch (fallbackErr) {
    pdfWorkerPromise = null;
    throw fallbackErr;
  }
}

/**
 * Picks the pdf.js execution mode once per page load:
 * - Web Worker when the browser allows it (fast, keeps the UI responsive).
 * - Main thread otherwise.
 *
 * Why not rely on pdf.js's built-in fallback? On worker failure pdf.js does
 * `import(workerSrc)` and caches that promise forever. If that import is blocked
 * too, every later render fails. Here the fallback loads the worker code as a
 * normal bundled chunk (loaded like the rest of the app, so `script-src 'self'`
 * is enough) and sets `globalThis.pdfjsWorker` BEFORE pdf.js reaches that import,
 * so pdf.js skips it and runs on the main thread.
 */
export function getPdfWorker(): Promise<PDFWorker | undefined> {
  if (pdfWorkerPromise) return pdfWorkerPromise;

  if (forceMainThreadFallback) {
    pdfWorkerPromise = loadMainThreadFallback();
    return pdfWorkerPromise;
  }

  const attemptPromise: Promise<PDFWorker | undefined> = bootWebWorker()
    .then((port) => {
      try {
        const pdfWorker = PDFWorker.create({ port });
        const onRuntimeError = () => {
          port.removeEventListener('error', onRuntimeError);
          port.removeEventListener('messageerror', onRuntimeError);
          forceMainThreadFallback = true;
          if (pdfWorkerPromise === attemptPromise) {
            pdfWorkerPromise = null;
          }
          port.terminate();
        };
        port.addEventListener('error', onRuntimeError);
        port.addEventListener('messageerror', onRuntimeError);
        return pdfWorker;
      } catch (err) {
        port.terminate();
        throw err;
      }
    })
    .catch((err: unknown) => loadMainThreadFallback(err));

  pdfWorkerPromise = attemptPromise;
  return pdfWorkerPromise;
}

export interface PdfRenderResult {
  imageDataUri: string;
  pageCount: number;
  width: number;
  height: number;
  blocks: CopyBlock[];
}

export interface PositionedToken {
  text: string;
  x: number;
  endX: number;
  y: number;
  centerY: number;
  fontHeight: number;
}

export function decodeDataUriToUint8Array(dataUri: string): Uint8Array {
  if (typeof dataUri !== 'string' || dataUri.length === 0) {
    throw new Error('Invalid base64 PDF payload: empty input.');
  }
  const commaIdx = dataUri.indexOf(',');
  const base64 = commaIdx >= 0 ? dataUri.slice(commaIdx + 1) : dataUri;
  const clean = base64.replace(/\s+/g, '');
  if (!clean || clean.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new Error('Invalid base64 PDF payload.');
  }
  let binary: string;
  try {
    binary = atob(clean);
  } catch {
    throw new Error('Failed to decode base64 PDF payload.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function clampPct(value: number): number {
  return Number(Math.max(2, Math.min(98, value)).toFixed(1));
}

export function groupTokensIntoBlocks(
  tokens: PositionedToken[],
  viewportWidth: number,
  viewportHeight: number
): CopyBlock[] {
  if (tokens.length === 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return [];
  }

  // Strictly transitive Y sort, then cluster into vertical line buckets using each bucket's anchor Y,
  // then sort each bucket strictly left-to-right by X.
  const byY = [...tokens].sort((a, b) => a.y - b.y);

  interface VerticalBucket {
    anchorY: number;
    maxFontHeight: number;
    tokens: PositionedToken[];
  }

  const buckets: VerticalBucket[] = [];
  for (const tok of byY) {
    const prevBucket = buckets[buckets.length - 1];
    if (prevBucket) {
      const lineTol = Math.max(prevBucket.maxFontHeight, tok.fontHeight, 8) * 0.55;
      if (Math.abs(tok.y - prevBucket.anchorY) <= lineTol) {
        prevBucket.tokens.push(tok);
        prevBucket.maxFontHeight = Math.max(prevBucket.maxFontHeight, tok.fontHeight);
        continue;
      }
    }
    buckets.push({
      anchorY: tok.y,
      maxFontHeight: tok.fontHeight,
      tokens: [tok]
    });
  }

  const ordered: PositionedToken[] = [];
  for (const bucket of buckets) {
    bucket.tokens.sort((a, b) => a.x - b.x);
    ordered.push(...bucket.tokens);
  }

  interface LineGroup {
    text: string;
    startX: number;
    endX: number;
    y: number;
    centerYSum: number;
    count: number;
    fontHeight: number;
  }

  const groups: LineGroup[] = [];

  for (const tok of ordered) {
    const prev = groups[groups.length - 1];
    if (prev) {
      const refHeight = Math.max(prev.fontHeight, tok.fontHeight, 8);
      const sameLine = Math.abs(tok.y - prev.y) <= refHeight * 0.65;
      const gap = tok.x - prev.endX;
      const maxInlineGap = Math.max(refHeight * 3.5, viewportWidth * 0.08);
      const isInline = sameLine && gap >= -refHeight * 0.6 && gap <= maxInlineGap;

      if (isInline) {
        const needsSpace =
          gap > refHeight * 0.14 &&
          !prev.text.endsWith(' ') &&
          !tok.text.startsWith(' ') &&
          !/^[,.;:!?%)\]]/.test(tok.text);
        prev.text = needsSpace ? `${prev.text} ${tok.text}` : `${prev.text}${tok.text}`;
        prev.endX = Math.max(prev.endX, tok.endX);
        prev.centerYSum += tok.centerY;
        prev.count += 1;
        prev.fontHeight = Math.max(prev.fontHeight, tok.fontHeight);
        continue;
      }
    }

    groups.push({
      text: tok.text,
      startX: tok.x,
      endX: tok.endX,
      y: tok.y,
      centerYSum: tok.centerY,
      count: 1,
      fontHeight: tok.fontHeight
    });
  }

  return groups
    .map((g) => {
      const text = g.text.replace(/\s+/g, ' ').trim();
      const centerX = (g.startX + g.endX) / 2;
      const centerY = g.centerYSum / g.count;
      return {
        text,
        xPct: clampPct((centerX / viewportWidth) * 100),
        yPct: clampPct((centerY / viewportHeight) * 100)
      };
    })
    .filter((b) => b.text.length > 0);
}

function computeClampedRenderScale(baseWidth: number, baseHeight: number): number {
  let scale = baseWidth > 0 ? Math.min(2.2, Math.max(1.25, 960 / baseWidth)) : 1.5;
  const maxDim = Math.max(baseWidth, baseHeight);
  if (maxDim > 0) {
    scale = Math.min(scale, MAX_RENDER_DIM / maxDim);
  }
  const basePixels = baseWidth * baseHeight;
  if (basePixels > 0) {
    scale = Math.min(scale, Math.sqrt(MAX_RENDER_PIXELS / basePixels));
  }
  return Math.max(0.1, scale);
}

export async function renderPdfAttachment(
  dataUri: string,
  pageNum = 1
): Promise<PdfRenderResult> {
  const bytes = decodeDataUriToUint8Array(dataUri);
  const loadingTask = getDocument({
    data: bytes,
    useSystemFonts: true,
    // Shared real worker, or undefined for main-thread mode. A worker we pass in is
    // NOT destroyed by loadingTask.destroy(), so it is reused across renders.
    worker: await getPdfWorker()
  });
  const pdf = await loadingTask.promise;

  try {
    const pageCount = pdf.numPages;
    const safePageNum = Math.max(1, Math.min(pageCount, Math.floor(pageNum) || 1));
    const page = await pdf.getPage(safePageNum);

    try {
      const baseViewport = page.getViewport({ scale: 1 });
      const targetScale = computeClampedRenderScale(baseViewport.width, baseViewport.height);
      const viewport = page.getViewport({ scale: targetScale });

      const canvas = document.createElement('canvas');
      const renderedWidth = Math.max(1, Math.round(viewport.width));
      const renderedHeight = Math.max(1, Math.round(viewport.height));
      let imageDataUri = '';

      try {
        canvas.width = renderedWidth;
        canvas.height = renderedHeight;

        const ctx = canvas.getContext('2d');
        if (!ctx) {
          throw new Error('Could not initialize 2D canvas context for PDF rendering.');
        }

        // Paint crisp white paper backdrop before rendering PDF page
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({
          canvas,
          canvasContext: ctx,
          viewport
        }).promise;

        imageDataUri = canvas.toDataURL('image/png');
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }

      // Extract real text layer items + exact viewport spatial coordinates
      const textContent = await page.getTextContent();
      const tokens: PositionedToken[] = [];

      for (const rawItem of textContent.items) {
        if (!('str' in rawItem) || typeof rawItem.str !== 'string') continue;
        const text = rawItem.str.trim();
        if (!text) continue;

        const tx = Util.transform(viewport.transform, rawItem.transform);
        const x = Number(tx[4]) || 0;
        const y = Number(tx[5]) || 0;
        const fontHeight = Math.max(
          6,
          Math.hypot(Number(tx[2]) || 0, Number(tx[3]) || 0) ||
            Math.hypot(Number(tx[0]) || 0, Number(tx[1]) || 0) ||
            12
        );
        const width = Math.max(
          fontHeight * 0.5,
          (Number(rawItem.width) || 0) * viewport.scale
        );

        tokens.push({
          text,
          x,
          endX: x + width,
          y,
          centerY: y - fontHeight * 0.35,
          fontHeight
        });
      }

      const blocks = groupTokensIntoBlocks(tokens, viewport.width, viewport.height);

      return {
        imageDataUri,
        pageCount,
        width: renderedWidth,
        height: renderedHeight,
        blocks
      };
    } finally {
      page.cleanup();
    }
  } finally {
    await loadingTask.destroy();
  }
}
