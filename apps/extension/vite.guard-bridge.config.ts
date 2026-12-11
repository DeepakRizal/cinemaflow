import { defineConfig } from 'vite';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@cinemaflow/shared': path.resolve(__dirname, '../../packages/shared/src/index.ts'),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: false,
    target: 'es2022',
    lib: {
      entry: path.resolve(__dirname, 'src/content/popup-guard-bridge.ts'),
      name: 'CinemaFlowPopupGuardBridge',
      formats: ['iife'],
      fileName: () => 'popup-guard-bridge.js',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});

