import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Each file gets its own database; on a shared server, files run one after another.
    fileParallelism: process.env.DB_CLIENT === undefined || process.env.DB_CLIENT === 'better-sqlite3',
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
