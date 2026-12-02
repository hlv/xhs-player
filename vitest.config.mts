import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit-ts/**/*.test.ts'],
    benchmark: { include: ['tests/bench/**/*.bench.ts'] },
    environment: 'node',
    testTimeout: 60_000,
  },
});
