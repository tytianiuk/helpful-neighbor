import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    setupFiles: ['./src/test/setup-env.ts'],
    // Інтеграційні файли ділять одну тестову БД і Redis DB 15
    fileParallelism: false,
  },
});