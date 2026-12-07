/// <reference types="vite/client" />

// pdf.js ships no type declarations for its worker bundle. Only WorkerMessageHandler is read,
// by pdf.js itself, once the module is assigned to globalThis.pdfjsWorker (main-thread fallback).
declare module 'pdfjs-dist/build/pdf.worker.min.mjs' {
  export const WorkerMessageHandler: unknown;
}
