import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

// Copies the Tesseract worker, WASM cores, and English traineddata into <outDir>/ocr/,
// so src/ocrEngine.ts loads every OCR file from the app's own origin. Zero CDN requests.
const lightTableDir = path.dirname(fileURLToPath(import.meta.url));
const nodeModulesDir = path.join(lightTableDir, 'node_modules');

interface OcrAsset {
  fileName: string;
  sourcePath: string;
}

function findFirstExistingPath(candidates: string[], what: string): string {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`[prooflock-ocr-assets] ${what} not found. Looked in:\n  ${candidates.join('\n  ')}`);
}

function listOcrAssets(): OcrAsset[] {
  const workerPath = findFirstExistingPath(
    [path.join(nodeModulesDir, 'tesseract.js/dist/worker.min.js')],
    'Tesseract worker'
  );
  const coreDir = findFirstExistingPath(
    [
      path.join(nodeModulesDir, 'tesseract.js-core'),
      path.join(nodeModulesDir, 'tesseract.js/node_modules/tesseract.js-core')
    ],
    'tesseract.js-core'
  );
  // OEM 1 (LSTM only) matches the best_int model. The plain 4.0.0 model is the fallback.
  const traineddataPath = findFirstExistingPath(
    [
      path.join(nodeModulesDir, '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz'),
      path.join(nodeModulesDir, '@tesseract.js-data/eng/4.0.0/eng.traineddata.gz')
    ],
    'English traineddata'
  );

  const assets: OcrAsset[] = [
    { fileName: 'worker.min.js', sourcePath: workerPath },
    { fileName: 'eng.traineddata.gz', sourcePath: traineddataPath }
  ];
  for (const name of fs.readdirSync(coreDir).sort()) {
    // OEM 1 (LSTM only) uses only *-lstm.js and *-lstm.wasm (keeps Forge Custom UI bundle well under 50 MB).
    const isCoreFile =
      name.startsWith('tesseract-core') &&
      name.includes('-lstm.') &&
      !name.endsWith('.wasm.js') &&
      (name.endsWith('.js') || name.endsWith('.wasm'));
    if (isCoreFile) {
      assets.push({ fileName: name, sourcePath: path.join(coreDir, name) });
    }
  }
  return assets;
}

function contentTypeFor(fileName: string): string {
  if (fileName.endsWith('.wasm')) return 'application/wasm';
  if (fileName.endsWith('.js')) return 'text/javascript';
  return 'application/octet-stream';
}

export function copyOcrAssets(): Plugin {
  return {
    name: 'prooflock-ocr-assets',
    // Dev server: serve the same files at /ocr/ without copying them.
    configureServer(server) {
      const sourceByUrl = new Map<string, string>();
      for (const asset of listOcrAssets()) {
        sourceByUrl.set(`/ocr/${asset.fileName}`, asset.sourcePath);
      }
      server.middlewares.use((req, res, next) => {
        const urlPath = (req.url || '').split('?')[0];
        const sourcePath = sourceByUrl.get(urlPath);
        if (!sourcePath) {
          next();
          return;
        }
        res.setHeader('Content-Type', contentTypeFor(sourcePath));
        fs.createReadStream(sourcePath).pipe(res);
      });
    },
    generateBundle() {
      for (const asset of listOcrAssets()) {
        this.emitFile({
          type: 'asset',
          fileName: `ocr/${asset.fileName}`,
          source: fs.readFileSync(asset.sourcePath)
        });
      }
    }
  };
}
