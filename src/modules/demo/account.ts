import { randomInt } from 'node:crypto';
import type { Client } from 'pg';
import '../../db/types.js';
import type { Tx } from '../../db/tx.js';
import type { IsoDate } from '../../lib/dates.js';
import { hashPassword } from '../../lib/password.js';
import { bootstrapUser, replacePasswordHash, revokeUserRefreshTokens } from '../auth/repository.js';
import { DEMO_EMAIL, DEMO_NAME, DEMO_WORKSPACE } from './data.js';
import { fill } from './fill.js';

// Conta de demonstração (BE-192, D-032). Tudo aqui roda com a conexão de `app_owner`, que não passa
// pelo RLS: a conta é sempre achada por `is_demo`, nunca por e-mail ou id recebido.

/** Recusa com uma mensagem para quem roda o comando. */
export class DemoError extends Error {}

const ATTEMPTS = 3;
/** Alguém usava a demonstração no mesmo instante: trava cruzada, ou gravou no que estava saindo. */
const RETRYABLE = new Set(['40001', '40P01', '23503', '23505']);

type Connection = Pick<Client, 'query'>;

/** Sem caracteres parecidos (0 e o, 1 e l), para poder ser ditada. */
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const newPassword = () =>
  Array.from({ length: 4 }, () =>
    Array.from({ length: 5 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''),
  ).join('-');

async function transaction<T>(db: Connection, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    await db.query('BEGIN');
    try {
      const result = await fn(db);
      await db.query('COMMIT');
      return result;
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {});
      const code = (e as { code?: unknown }).code;
      if (attempt >= ATTEMPTS || typeof code !== 'string' || !RETRYABLE.has(code)) throw e;
    }
  }
}

/** Hoje em São Paulo, pelo relógio do banco. */
async function todayInSaoPaulo(tx: Tx): Promise<IsoDate> {
  const { rows } = await tx.query<{ today: IsoDate }>(
    `SELECT (now() AT TIME ZONE 'America/Sao_Paulo')::date AS today`,
  );
  return rows[0]!.today;
}

const actAs = (tx: Tx, userId: string) =>
  tx.query(`SELECT set_config('app.user_id', $1::text, true)`, [userId]);

/** O usuário da demonstração, travado até o fim da transação. */
async function lockDemoUser(tx: Tx): Promise<string> {
  const { rows } = await tx.query<{ id: string }>('SELECT id FROM users WHERE is_demo FOR UPDATE');
  if (!rows[0]) throw new DemoError('não há conta de demonstração: crie com `create`');
  return rows[0].id;
}

/** O espaço da demonstração, travado. Só se for um, e só dela. */
async function lockDemoWorkspace(tx: Tx, userId: string): Promise<string> {
  const { rows } = await tx.query<{ id: string; members: number }>(
    `SELECT w.id, (SELECT count(*)::int FROM workspace_members o WHERE o.workspace_id = w.id) AS members
       FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
      WHERE m.user_id = $1
        FOR UPDATE OF w`,
    [userId],
  );
  if (rows.length !== 1 || rows[0]!.members !== 1) {
    throw new DemoError(
      'a conta de demonstração divide um espaço com alguém, ou não tem exatamente um: nada foi apagado',
    );
  }
  return rows[0]!.id;
}

/** Apaga o espaço, inclusive os ciclos fechados. A guarda deles volta a valer em seguida. */
async function purge(tx: Tx, workspaceId: string): Promise<void> {
  await tx.query(`SELECT set_config('app.purge', 'on', true)`);
  await tx.query('SELECT purge_workspace($1)', [workspaceId]);
  await tx.query(`SELECT set_config('app.purge', 'off', true)`);
}

export interface DemoOptions {
  /** Só para testes; o padrão é hoje em São Paulo. */
  today?: IsoDate;
}

/** Cria a conta e os dados. `undefined` se ela já existe: nada muda. */
export async function createDemo(
  db: Connection,
  { today }: DemoOptions = {},
): Promise<{ email: string; password: string } | undefined> {
  const { rowCount } = await db.query('SELECT 1 FROM users WHERE is_demo');
  if (rowCount) return undefined;
  const password = newPassword();
  const passwordHash = await hashPassword(password);
  await transaction(db, async (tx) => {
    const user = await bootstrapUser(tx, DEMO_EMAIL, DEMO_NAME, passwordHash);
    await tx.query(`UPDATE users SET is_demo = true, email_verified_at = now() WHERE id = $1`, [
      user.user_id,
    ]);
    await actAs(tx, user.user_id);
    await fill(tx, user.workspace_id, today ?? (await todayInSaoPaulo(tx)));
  });
  return { email: DEMO_EMAIL, password };
}

/**
 * Apaga e refaz os dados, numa transação só: se algo falhar, ficam os de antes. A senha, as sessões e o
 * `id` do espaço não mudam, então quem está usando continua dentro.
 */
export async function resetDemo(db: Connection, { today }: DemoOptions = {}): Promise<void> {
  await transaction(db, async (tx) => {
    const userId = await lockDemoUser(tx);
    const workspaceId = await lockDemoWorkspace(tx, userId);
    await purge(tx, workspaceId);
    await tx.query('SELECT create_workspace($1, $2, $3)', [userId, DEMO_WORKSPACE, workspaceId]);
    await actAs(tx, userId);
    await fill(tx, workspaceId, today ?? (await todayInSaoPaulo(tx)));
  });
}

/** Troca a senha e encerra todas as sessões. Um acesso já emitido ainda vale até 15 minutos. */
export async function changeDemoPassword(
  db: Connection,
): Promise<{ email: string; password: string }> {
  const password = newPassword();
  const passwordHash = await hashPassword(password);
  await transaction(db, async (tx) => {
    const userId = await lockDemoUser(tx);
    await replacePasswordHash(tx, userId, passwordHash);
    await revokeUserRefreshTokens(tx, userId);
  });
  return { email: DEMO_EMAIL, password };
}

/** Apaga a conta e os dados de vez. */
export async function removeDemo(db: Connection): Promise<void> {
  await transaction(db, async (tx) => {
    const userId = await lockDemoUser(tx);
    await purge(tx, await lockDemoWorkspace(tx, userId));
    await tx.query('DELETE FROM users WHERE id = $1', [userId]);
  });
}
