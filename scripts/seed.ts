/**
 * Dados de exemplo para desenvolvimento: a conta de demonstração (BE-192). Se ela já existe, refaz os
 * dados e mantém a senha; para outra senha, `npm run demo -- password`.
 */
import pg from 'pg';
import { createDemo, resetDemo } from '../src/modules/demo/account.js';

if (process.env.NODE_ENV === 'production') {
  console.error('db:seed é só para desenvolvimento. Em produção, use deploy/demo.sh.');
  process.exit(1);
}
const connectionString = process.env.MIGRATION_DATABASE_URL;
if (!connectionString) {
  console.error('Falta MIGRATION_DATABASE_URL.');
  process.exit(1);
}

const db = new pg.Client({ connectionString });
await db.connect();
try {
  const access = await createDemo(db);
  if (access) {
    console.log(`Conta criada: ${access.email} / ${access.password}`);
  } else {
    await resetDemo(db);
    console.log('Dados refeitos. A senha não mudou.');
  }
} finally {
  await db.end();
}
