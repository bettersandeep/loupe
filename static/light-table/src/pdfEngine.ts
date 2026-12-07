import { GlobalWorkerOptions, PDFWorker, Util, getDocument } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { CopyBlock } from './types';

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// How long a Web Worker gets to boot and post pdf.js's "ready" message before we give up on it.
const WORKER_BOOT_TIMEOUT_MS = 10000;

/**
 * Starts the pdf.js Web Worker and resolves once it posts its "ready" message.
 * Rejects if the browser refuses the Worker (Jira's iframe CSP may block `worker-src`),
 * if the worker script errors, or if it never answers.
 */
function bootWebWorker(): Promise<Worker> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(pdfWorkerUrl, { type: 'module' });
    const fail = (reason: string) => {
      clearTimeout(timer);
      worker.terminate();
      reject(new Error(reason));
    };
    const timer = setTimeout(() => fail('pdf.js worker did not start in time'), WORKER_BOOT_TIMEOUT_MS);
    worker.addEventListener('error', () => fail('pdf.js worker failed to load'), { once: true });
    worker.addEventListener('messageerror', () => fail('pdf.js worker message error'), { once: true });
    worker.addEventListener('message', (event) => {
      if (event.data?.action !== 'ready') return;
      clearTimeout(timer);
      resolve(worker);
    });
  });
}

let pdfWorkerPromise: Promise<PDFWorker | undefined> | null = null;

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
function getPdfWorker(): Promise<PDFWorker | undefined> {
  pdfWorkerPromise ??= bootWebWorker()
    .then((port) => PDFWorker.create({ port }))
    .catch(async (err: unknown) => {
      console.warn('[pdfEngine] Web Worker unavailable, parsing PDFs on the main thread:', err);
      (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = await import('pdfjs-dist/build/pdf.worker.min.mjs');
      // undefined = let getDocument create its own (fake, main-thread) worker per document.
      return undefined;
    });
  return pdfWorkerPromise;
}

export interface PdfRenderResult {
  imageDataUri: string;
  pageCount: number;
  width: number;
  height: number;
  blocks: CopyBlock[];
}

interface PositionedToken {
  text: string;
  x: number;
  endX: number;
  y: number;
  centerY: number;
  fontHeight: number;
}

function decodeDataUriToUint8Array(dataUri: string): Uint8Array {
  const commaIdx = dataUri.indexOf(',');
  const base64 = commaIdx >= 0 ? dataUri.slice(commaIdx + 1) : dataUri;
  const clean = base64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function clampPct(value: number): number {
  return Number(Math.max(2, Math.min(98, value)).toFixed(1));
}

function groupTokensIntoBlocks(
  tokens: PositionedToken[],
  viewportWidth: number,
  viewportHeight: number
): CopyBlock[] {
  if (tokens.length === 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return [];
  }

  // Sort roughly top-to-bottom, then left-to-right
  const sorted = [...tokens].sort((a, b) => {
    const lineTol = Math.max(a.fontHeight, b.fontHeight) * 0.55;
    if (Math.abs(a.y - b.y) <= lineTol) {
      return a.x - b.x;
    }
    return a.y - b.y;
  });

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

  for (const tok of sorted) {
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
      const targetScale =
        baseViewport.width > 0
          ? Math.min(2.2, Math.max(1.25, 960 / baseViewport.width))
          : 1.5;
      const viewport = page.getViewport({ scale: targetScale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));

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

      const imageDataUri = canvas.toDataURL('image/png');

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
        width: canvas.width,
        height: canvas.height,
        blocks
      };
    } finally {
      page.cleanup();
    }
  } finally {
    await loadingTask.destroy();
  }
}
