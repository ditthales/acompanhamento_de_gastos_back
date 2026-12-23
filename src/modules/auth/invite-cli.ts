/**
 * Cria um convite de cadastro e mostra o link, uma única vez (BE-145).
 *
 *   npm run invite -- --email pessoa@exemplo.com
 *
 * Em produção: `deploy/invite.sh`. Fica neste módulo porque o banco sem usuário só pode ser acessado
 * daqui (regra de lint do BE-004).
 */
import { parseArgs } from 'node:util';
import { loadConfigOrExit } from '../../config.js';
import { closePool, initPool } from '../../db/pool.js';
import { createInvite, INVITE_TTL_DAYS, inviteLink } from './invites.js';
import { Email } from './schemas.js';

function readEmail(): string | undefined {
  const { values } = parseArgs({ options: { email: { type: 'string' } } });
  return values.email === undefined ? undefined : Email.parse(values.email);
}

let email: string | undefined;
try {
  email = readEmail();
} catch {
  console.error('Uso: npm run invite -- [--email pessoa@exemplo.com]');
  process.exit(1);
}

const config = loadConfigOrExit();
initPool(config);
try {
  const code = await createInvite(email);
  console.log(`Convite para ${email ?? 'qualquer e-mail'}, vale ${INVITE_TTL_DAYS} dias e um uso:`);
  // A primeira origem do CORS é o endereço do app.
  console.log(inviteLink(config.corsOrigins[0]!, code));
  if (config.registrationMode === 'closed') {
    console.warn('Atenção: REGISTRATION_MODE=closed. O convite só vai valer no modo invite.');
  }
} finally {
  await closePool();
}
