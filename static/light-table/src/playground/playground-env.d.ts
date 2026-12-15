// vite.playground.config.ts aliases this name to the repo-level src/demoAssets.js (real 960x540 NovaCard PNGs).
declare module 'prooflock-demo-assets' {
  export const DEMO_BANNERS: Record<string, string>;
  export const DEMO_COPY_LAYERS: Record<string, { blocks: { text: string; xPct: number; yPct: number }[] }>;
}
