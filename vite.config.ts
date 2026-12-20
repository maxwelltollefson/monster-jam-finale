import { defineConfig } from 'vite';

// base './' so the built bundle works from a GitHub Pages subpath.
export default defineConfig({
  base: './',
  server: { host: '0.0.0.0', port: 8777, strictPort: false },
  preview: { host: '0.0.0.0', port: 8778 },
  build: { target: 'es2022', chunkSizeWarningLimit: 8000, assetsInlineLimit: 0 },
  esbuild: { target: 'es2022' },
});
