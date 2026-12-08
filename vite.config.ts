import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  root: '.',
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'src/shared'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:4181',
      '/v0': 'http://127.0.0.1:4181',
      '/integrations': 'http://127.0.0.1:4181',
      '/uploads': 'http://127.0.0.1:4181',
      '/ws': {
        target: 'ws://127.0.0.1:4181',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist/web',
    emptyOutDir: true,
  },
});
