import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@agentsmcp/sdk': new URL('./packages/sdk/src/index.ts', import.meta.url).pathname,
    },
  },
  test: {
    include: ['packages/**/*.test.ts', 'spec/**/*.test.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
