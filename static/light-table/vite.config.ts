import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { copyOcrAssets } from './ocrAssetsPlugin';

export default defineConfig({
  plugins: [react(), copyOcrAssets()],
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Explicit chunk budget (minified, before gzip):
    // - main chunk = React 19 + Mantine + app (~580 kB, ~180 kB gzip), all needed at boot.
    // - pdfEngine chunk = pdfjs-dist (~500 kB), loaded lazily only when a PDF proof is opened.
    // - pdf.worker.min chunk = pdf.js worker code (~1.23 MB), loaded ONLY when the browser blocks
    //   Web Workers (e.g. Jira iframe CSP) and pdfEngine falls back to main-thread parsing.
    // Raise this deliberately if a new dependency pushes a chunk past the budget.
    chunkSizeWarningLimit: 1300
  }
});
