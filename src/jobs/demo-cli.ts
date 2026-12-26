/**
 * Conta de demonstração (BE-192).
 *
 *   npm run demo -- create     cria a conta e os dados, e mostra o e-mail e a senha uma única vez
 *   npm run demo -- reset      apaga e refaz os dados
 *   npm run demo -- password   troca a senha, mostra uma vez e encerra as sessões
 *   npm run demo -- remove     apaga a conta e os dados
 *
 * Em produção: `deploy/demo.sh`, e `reset` todo dia às 5h. Usa a conexão de `app_owner`, que a API não
 * tem.
 */
import pg from 'pg';
import {
  changeDemoPassword,
  createDemo,
  DemoError,
  removeDemo,
  resetDemo,
} from '../modules/demo/account.js';

const showAccess = ({ email, password }: { email: string; password: string }) => {
  console.log(`E-mail: ${email}`);
  console.log(`Senha:  ${password}`);
  console.log('A senha não aparece de novo. Para trocar: password');
};

const COMMANDS: Record<string, (db: pg.Client) => Promise<void>> = {
  async create(db) {
    const access = await createDemo(db);
    if (access) showAccess(access);
    else console.log('A conta de demonstração já existe. Nada mudou.');
  },
  async reset(db) {
    const start = performance.now();
    await resetDemo(db);
    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    console.log(`Dados da demonstração refeitos em ${seconds} s.`);
  },
  async password(db) {
    showAccess(await changeDemoPassword(db));
  },
  async remove(db) {
    await removeDemo(db);
    console.log('Conta de demonstração apagada.');
  },
};

const args = process.argv.slice(2);
const command = args.length === 1 && Object.hasOwn(COMMANDS, args[0]!) ? COMMANDS[args[0]!] : null;
if (!command) {
  console.error(`Uso: npm run demo -- ${Object.keys(COMMANDS).join('|')}`);
  process.exit(1);
}
const connectionString = process.env.MIGRATION_DATABASE_URL;
if (!connectionString) {
  console.error('Falta MIGRATION_DATABASE_URL.');
  process.exit(1);
}

const db = new pg.Client({ connectionString, application_name: 'gastos-demo' });
await db.connect();
try {
  await command(db);
} catch (e) {
  if (!(e instanceof DemoError)) throw e;
  console.error(`ERRO: ${e.message}`);
  process.exitCode = 1;
} finally {
  await db.end();
}
