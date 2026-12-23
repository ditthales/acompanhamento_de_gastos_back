/**
 * Desfaz a exclusão de uma conta, até 30 dias depois (BE-150).
 *
 *   npm run restore-user -- --email pessoa@exemplo.com
 *
 * Em produção: `deploy/restore-user.sh`. Fica neste módulo porque o banco sem usuário só pode ser
 * acessado daqui (regra de lint do BE-004).
 */
import { parseArgs } from 'node:util';
import { loadConfigOrExit } from '../../config.js';
import { closePool, initPool } from '../../db/pool.js';
import { withAnonTx } from '../../db/tx.js';
import { DELETION_GRACE_DAYS, restoreDeletedUser } from './repository.js';
import { Email } from './schemas.js';

let email: string;
try {
  email = Email.parse(parseArgs({ options: { email: { type: 'string' } } }).values.email);
} catch {
  console.error('Uso: npm run restore-user -- --email pessoa@exemplo.com');
  process.exit(1);
}

initPool(loadConfigOrExit());
try {
  if (await withAnonTx((tx) => restoreDeletedUser(tx, email))) {
    console.log(`Conta de ${email} restaurada. A pessoa entra com a senha de antes.`);
  } else {
    console.error(`Nenhuma conta de ${email} excluída nos últimos ${DELETION_GRACE_DAYS} dias.`);
    process.exitCode = 1;
  }
} finally {
  await closePool();
}
