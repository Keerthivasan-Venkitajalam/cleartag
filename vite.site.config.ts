import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// The website: the same studio page as the extension, served as static files (GitHub Pages).
export default defineConfig({
  root: resolve(import.meta.dirname, 'src/entrypoints/studio'),
  publicDir: resolve(import.meta.dirname, 'public'),
  base: './',
  build: { outDir: resolve(import.meta.dirname, 'dist'), emptyOutDir: true, target: 'es2022' },
});
