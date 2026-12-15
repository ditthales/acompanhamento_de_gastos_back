/**
 * Gera o `openapi.json` (BE-009) a partir das rotas registradas: sobe a app sem `listen`, chama
 * `app.ready()` e grava `app.swagger()`. Não conecta no banco.
 *
 * Uso: `npm run openapi` (grava `openapi.json` na raiz) ou `npm run openapi -- caminho.json`.
 * Variáveis de ambiente ausentes recebem valores de exemplo, para rodar no CI sem `.env`.
 */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildApp } from '../src/app.js';
import { parseConfig } from '../src/config.js';

const PLACEHOLDERS: Record<string, string> = {
  DATABASE_URL: 'postgres://app_user:x@localhost:5432/gastos',
  MIGRATION_DATABASE_URL: 'postgres://app_owner:x@localhost:5432/gastos',
  JWT_SECRET: 'so-para-gerar-o-openapi-nao-usar-em-producao',
  ACCESS_TOKEN_TTL: '15m',
  REFRESH_TOKEN_TTL: '30d',
  CORS_ORIGINS: 'http://localhost:5173',
  COOKIE_DOMAIN: 'localhost',
};

const out = path.resolve(process.argv[2] ?? 'openapi.json');
const config = parseConfig({ ...PLACEHOLDERS, ...process.env, LOG_LEVEL: 'silent' });
const app = await buildApp(config, { logger: false });
await app.ready();
await writeFile(out, `${JSON.stringify(app.swagger(), null, 2)}\n`);
await app.close();
console.log(`OpenAPI gravado em ${out}`);
