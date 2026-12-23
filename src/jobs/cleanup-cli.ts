/**
 * Limpeza diária (BE-151). Mostra só as contagens.
 *
 *   npm run cleanup              apaga
 *   npm run cleanup -- --dry-run mostra o que apagaria
 *
 * Em produção: `deploy/cleanup.sh`, todo dia às 4h30. Usa a conexão de `app_owner`, que a API não tem.
 */
import { parseArgs } from 'node:util';
import pg from 'pg';
import { cleanup } from './cleanup.js';

let dryRun: boolean;
try {
  const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false } } });
  dryRun = values['dry-run'];
} catch {
  console.error('Uso: npm run cleanup [-- --dry-run]');
  process.exit(1);
}
const connectionString = process.env.MIGRATION_DATABASE_URL;
if (!connectionString) {
  console.error('Falta MIGRATION_DATABASE_URL.');
  process.exit(1);
}

const client = new pg.Client({ connectionString, application_name: 'gastos-cleanup' });
await client.connect();
try {
  const counts = await cleanup(client, { dryRun });
  const summary = Object.entries(counts).map(([name, n]) => `${name}: ${n}`);
  console.log(`${dryRun ? 'Apagaria' : 'Apagados'}: ${summary.join(', ')}`);
} finally {
  await client.end();
}
