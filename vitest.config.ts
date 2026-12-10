import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/setupEnv.ts'],
    environment: 'node',
    testTimeout: 20000,
    hookTimeout: 60000
  }
});
