import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: 'build',
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        entry: resolve(import.meta.dirname, 'deadbus-network.html'),
        'gate-config': resolve(import.meta.dirname, 'deadbus-gate-config.html'),
        panel: resolve(import.meta.dirname, 'deadbus-panel.html'),
      },
    },
  },
});
