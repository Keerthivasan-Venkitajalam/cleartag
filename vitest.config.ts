import { defineConfig } from 'vitest/config';

// *.local.test.ts: ad-hoc checks against real-world PDFs that are not in the repository.
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], exclude: ['**/*.local.test.ts', '**/node_modules/**'], testTimeout: 60_000 } });
