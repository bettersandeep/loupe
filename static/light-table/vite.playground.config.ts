import { fileURLToPath } from 'node:url';
import { defineConfig, searchForWorkspaceRoot, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { copyOcrAssets } from './ocrAssetsPlugin';

// Static, zero-install web playground. Same App.tsx as the Forge build (vite.config.ts),
// with '@forge/bridge' swapped for an in-browser shim. Output: dist-playground/.
const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const repoRoot = here('../..');

// Static hosts serve index.html at "/". The source file cannot be index.html (that is the Forge entry).
const servePlaygroundAsIndex: Plugin = {
  name: 'prooflock-playground-as-index',
  enforce: 'post',
  generateBundle(_options, bundle) {
    const page = bundle['playground.html'];
    if (page) page.fileName = 'index.html';
  }
};

export default defineConfig({
  plugins: [react(), servePlaygroundAsIndex, copyOcrAssets()],
  base: './',
  resolve: {
    alias: {
      '@forge/bridge': here('src/playground/forgeBridgeShim.ts'),
      'prooflock-demo-assets': here('../../src/demoAssets.js'),
      'prooflock-skills': here('../../skills')
    }
  },
  server: {
    // The dev server must also read ../../src/demoAssets.js and ../../skills/.
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), repoRoot] }
  },
  build: {
    outDir: 'dist-playground',
    emptyOutDir: true,
    rollupOptions: {
      input: { index: here('playground.html') }
    },
    // The lazy demoAssets chunk holds three base64 960x540 PNGs (~1.3 MB) and loads after first paint.
    chunkSizeWarningLimit: 1400
  }
});
