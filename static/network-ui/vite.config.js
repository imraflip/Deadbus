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
        entry: resolve(__dirname, 'deadbus-network.html'),
        'gate-config': resolve(__dirname, 'deadbus-gate-config.html'),
        panel: resolve(__dirname, 'deadbus-panel.html'),
      },
    },
  },
});
