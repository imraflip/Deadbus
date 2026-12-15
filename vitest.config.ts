import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/engine/**/*.test.ts', 'tests/services/**/*.test.ts'],
    passWithNoTests: false,
  },
});
