import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Sobe um único PostgreSQL 16 (Testcontainers) por execução, roda as migrações e faz uma cópia do banco
    // para cada processo: resetDb() esvazia só a do próprio (BE-219).
    globalSetup: ['test/global-setup.ts'],
    // Para investigar com um arquivo por vez: `npm test -- --maxWorkers=1`.
    maxWorkers: Math.min(availableParallelism(), 8),
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
