import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import { adoptLegacyEnv } from './src/env.ts';

// SITE_TEST_DB_URL comes from .env when present; without it the database tests are skipped.
if (existsSync('.env')) process.loadEnvFile('.env');
adoptLegacyEnv();

export default defineConfig({
  test: { include: ['test/**/*.spec.ts'], fileParallelism: false },
});
