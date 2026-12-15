import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Sobe um único PostgreSQL 16 (Testcontainers) por execução e roda as migrações.
    globalSetup: ['test/global-setup.ts'],
    // Todos os testes compartilham o mesmo banco e chamam resetDb() em beforeEach:
    // rodar os arquivos em sequência evita que um TRUNCATE apague dados de outro arquivo.
    fileParallelism: false,
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
