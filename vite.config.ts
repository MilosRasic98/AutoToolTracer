import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Static, server-less app. `base: './'` makes every emitted URL relative so the
// build works from any sub-path (GitHub Pages serves it under /<repository>/).
export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  // Workers are ES modules (needed for dynamic import + code splitting inside workers).
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    // Emscripten ESM glue that locates its .wasm via `new URL(..., import.meta.url)`.
    // Keep them out of the dep pre-bundle so that URL stays truthful in dev
    // (the loaders in src/core/wasm also pass an explicit `locateFile`).
    exclude: ['manifold-3d', 'replicad-opencascadejs'],
    // Deps that are only imported from workers / lazy chunks: pre-bundle them at
    // server start instead of discovering them late (which forces a page reload).
    include: [
      '@techstark/opencv-js',
      'clipper-lib',
      'comlink',
      'replicad',
      'three',
      'fflate',
      'idb-keyval',
      'exifr',
      'zustand',
      'zustand/middleware/immer',
      'immer',
    ],
  },
  build: {
    target: 'es2022',
    // opencv.js alone is ~13 MB (wasm embedded), lives in its own lazy worker chunk.
    chunkSizeWarningLimit: 16000,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}', 'tests/**/*.test.{ts,tsx}'],
    // WASM kernels take a while to instantiate (OpenCascade ~23 MB, OpenCV ~13 MB).
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
