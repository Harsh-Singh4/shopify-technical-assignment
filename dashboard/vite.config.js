import { defineConfig } from 'vite';

export default defineConfig({
  base: '/audit/',
  esbuild: { jsx: 'automatic' },
  server: { proxy: { '/api': 'http://127.0.0.1:5000' } },
});
