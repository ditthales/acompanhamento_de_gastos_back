/**
 * Põe um e-mail de teste na fila, para conferir a entrega (BE-146). Quem envia é a API, em até 10 s.
 * Em produção: `deploy/send-test-email.sh`.
 */
import { z } from 'zod';
import { loadConfigOrExit } from '../../config.js';
import { closePool, initPool } from '../../db/pool.js';
import { withAnonTx } from '../../db/tx.js';
import { enqueueEmail } from './outbox.js';

const to = z.email().safeParse(process.argv[2]);
if (!to.success) {
  console.error('Uso: send-test-email <e-mail>');
  process.exit(1);
}

initPool(loadConfigOrExit());
try {
  await withAnonTx((tx) => enqueueEmail(tx, to.data, 'teste', {}));
  console.log('Na fila: deve chegar em menos de um minuto.');
} finally {
  await closePool();
}
