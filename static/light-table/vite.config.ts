import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Explicit chunk budget (minified, before gzip):
    // - main chunk = React 19 + Mantine + app (~580 kB, ~180 kB gzip), all needed at boot.
    // - pdfEngine chunk = pdfjs-dist (~500 kB), loaded lazily only when a PDF proof is opened.
    // Raise this deliberately if a new dependency pushes a chunk past the budget.
    chunkSizeWarningLimit: 650
  }
});
