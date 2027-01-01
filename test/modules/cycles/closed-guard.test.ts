import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { translatePgError } from '../../../src/db/errors.js';
import { ApiError } from '../../../src/lib/errors.js';
import { assertCycleWritable } from '../../../src/modules/cycles/guard.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import { makeAccount, makeCycle, makePerson, makeRegisteredUser } from '../../helpers/factories.js';

describe('guarda de ciclo fechado (BE-064)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /**
   * nov-26 fechado com um lançamento (com parte da Parceira), uma fatura e um acerto; dez-26
   * aberto com um lançamento. O histórico do fechado é gravado sem o gatilho, como se tivesse
   * sido lançado antes do fechamento.
   */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    });
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const { rows: t } = await asOwnerUnguarded<{ id: string; cycle_id: string }>(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                 amount_cents, occurred_on)
       VALUES ($1, $2, 'expense', $4, 'Mercado nov', 10000, '2026-11-10'),
              ($1, $3, 'expense', $4, 'Mercado dez', 20000, '2026-12-10')
       RETURNING id, cycle_id`,
      [ws.id, nov.id, dec.id, inter.id],
    );
    const closedTx = t.find((r) => r.cycle_id === nov.id)!.id;
    const openTx = t.find((r) => r.cycle_id === dec.id)!.id;
    await asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 4000)`,
      [ws.id, closedTx, parceira.id],
    );
    const { rows: st } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date,
                                       settled_at, settled_amount_cents)
       VALUES ($1, $2, $3, '2026-12-03', '2026-12-10', now(), 10000) RETURNING id`,
      [ws.id, inter.id, nov.id],
    );
    const { rows: se } = await asOwnerUnguarded<{ id: string }>(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, 4000, '2026-11-20') RETURNING id`,
      [ws.id, parceira.id, nov.id],
    );
    return {
      ana,
      ws,
      nov,
      dec,
      inter,
      parceira,
      closedTx,
      openTx,
      statementId: st[0]!.id,
      settlementId: se[0]!.id,
    };
  };

  type Setup = Awaited<ReturnType<typeof setup>>;

  /** Roda `sql` como app_user (RLS, como a API) e devolve o erro do Postgres, se houver. */
  const dbError = async (s: Setup, sql: string, params: unknown[]) =>
    asAppUser(s.ana.id, async (client) => {
      try {
        await client.query(sql, params);
        return undefined;
      } catch (e) {
        return e as { code?: string; message: string };
      }
    });

  describe('endpoints de escrita em ciclo fechado → 409 CYCLE_CLOSED', () => {
    it.each([
      { method: 'POST' as const, what: 'pagar fatura (BE-062)' },
      { method: 'DELETE' as const, what: 'desfazer pagamento da fatura (BE-063)' },
    ])('$method {ws}/statements/{id}/settle: $what', async ({ method }) => {
      const s = await setup();

      const res = await app.inject({
        method,
        url: `/v1/workspaces/${s.ana.workspaceId}/statements/${s.statementId}/settle`,
        headers: await login(s.ana),
      });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
    });

    // Ligados pelas issues de cada endpoint (cada uma tem este teste na Definição de pronto).
    it('POST {ws}/transactions (BE-071): criar lançamento no ciclo fechado', async () => {
      const s = await setup();

      const res = await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${s.ana.workspaceId}/transactions`,
        headers: await login(s.ana),
        payload: {
          type: 'expense',
          description: 'Atrasado',
          amount_cents: 1000,
          occurred_on: '2026-11-20',
          cycle_id: s.nov.id,
        },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
    });
    it.each([
      { what: 'editar lançamento do ciclo fechado', target: 'closedTx' as const, payload: {} },
      {
        what: 'mover lançamento do aberto para o fechado',
        target: 'openTx' as const,
        payload: { move: true },
      },
    ])('PATCH {ws}/transactions/{id} (BE-073): $what', async ({ target, payload }) => {
      const s = await setup();

      const res = await app.inject({
        method: 'PATCH',
        url: `/v1/workspaces/${s.ana.workspaceId}/transactions/${s[target]}`,
        headers: await login(s.ana),
        payload: 'move' in payload ? { cycle_id: s.nov.id } : { notes: 'corrigido' },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
    });
    it('DELETE {ws}/transactions/{id} (BE-074): excluir lançamento do ciclo fechado', async () => {
      const s = await setup();

      const res = await app.inject({
        method: 'DELETE',
        url: `/v1/workspaces/${s.ana.workspaceId}/transactions/${s.closedTx}`,
        headers: await login(s.ana),
      });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
    });
    it('POST {ws}/transactions/{id}/settle (BE-075): marcar pago no ciclo fechado', async () => {
      const s = await setup();
      // Fora do cartão: no cartão, o 422 settle_statement_instead vem antes da guarda.
      const { rows } = await asOwnerUnguarded<{ id: string }>(
        `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents,
                                   occurred_on, due_date)
         VALUES ($1, $2, 'expense', 'Luz', 20000, '2026-11-10', '2026-11-15') RETURNING id`,
        [s.ws.id, s.nov.id],
      );

      const res = await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${s.ana.workspaceId}/transactions/${rows[0]!.id}/settle`,
        headers: await login(s.ana),
      });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
    });
    it('DELETE {ws}/transactions/{id}/settle (BE-076): desmarcar pago no ciclo fechado', async () => {
      const s = await setup();
      const { rows } = await asOwnerUnguarded<{ id: string }>(
        `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents,
                                   occurred_on, settled_at)
         VALUES ($1, $2, 'expense', 'Luz', 20000, '2026-11-10', now()) RETURNING id`,
        [s.ws.id, s.nov.id],
      );

      const res = await app.inject({
        method: 'DELETE',
        url: `/v1/workspaces/${s.ana.workspaceId}/transactions/${rows[0]!.id}/settle`,
        headers: await login(s.ana),
      });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('CYCLE_CLOSED');
    });
    it.todo('POST {ws}/settlements (BE-101): criar acerto no ciclo fechado');
    it.todo('DELETE {ws}/settlements/{id} (BE-102): apagar acerto do ciclo fechado');
    it('reabrir (BE-057) e criar lançamento (BE-071): 409 antes do reopen, 201 depois', async () => {
      const s = await setup();
      const headers = await login(s.ana);
      const create = () =>
        app.inject({
          method: 'POST',
          url: `/v1/workspaces/${s.ana.workspaceId}/transactions`,
          headers,
          payload: {
            type: 'expense',
            description: 'Esquecido',
            amount_cents: 1000,
            occurred_on: '2026-11-20',
          },
        });

      expect((await create()).statusCode).toBe(409);
      const reopen = await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${s.ana.workspaceId}/cycles/${s.nov.id}/reopen`,
        headers,
      });
      expect(reopen.statusCode).toBe(200);
      const res = await create();
      expect(res.statusCode).toBe(201);
      expect(res.json<{ cycle_id: string }>().cycle_id).toBe(s.nov.id);
    });
  });

  describe('gatilho no banco (como app_user)', () => {
    it.each([
      [
        'UPDATE em lançamento',
        `UPDATE transactions SET amount_cents = 1 WHERE id = $1`,
        'closedTx',
      ],
      [
        'exclusão suave de lançamento',
        `UPDATE transactions SET deleted_at = now() WHERE id = $1`,
        'closedTx',
      ],
      ['DELETE de lançamento', `DELETE FROM transactions WHERE id = $1`, 'closedTx'],
      [
        'UPDATE em parte',
        `UPDATE transaction_shares SET amount_cents = 1 WHERE transaction_id = $1`,
        'closedTx',
      ],
      ['DELETE de parte', `DELETE FROM transaction_shares WHERE transaction_id = $1`, 'closedTx'],
      [
        'UPDATE em fatura',
        `UPDATE account_statements SET settled_at = NULL WHERE id = $1`,
        'statementId',
      ],
      ['UPDATE em acerto', `UPDATE settlements SET amount_cents = 1 WHERE id = $1`, 'settlementId'],
      ['DELETE de acerto', `DELETE FROM settlements WHERE id = $1`, 'settlementId'],
    ] as const)('%s do ciclo fechado: P0001 CYCLE_CLOSED', async (_name, sql, key) => {
      const s = await setup();

      const err = await dbError(s, sql, [s[key]]);

      expect(err).toMatchObject({ code: 'P0001', message: 'CYCLE_CLOSED' });
    });

    it('INSERT de lançamento, parte, fatura e acerto no ciclo fechado: P0001', async () => {
      const s = await setup();
      const other = await makeAccount(s.ws, { name: 'Nubank', kind: 'credit_card' });

      const inserts: [string, unknown[]][] = [
        [
          `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents,
                                     occurred_on)
           VALUES ($1, $2, 'expense', 'Esquecido', 100, '2026-11-15')`,
          [s.ws.id, s.nov.id],
        ],
        [
          `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
           VALUES ($1, $2, (SELECT id FROM people WHERE workspace_id = $1 AND is_self), 1)`,
          [s.ws.id, s.closedTx],
        ],
        [
          `INSERT INTO account_statements (workspace_id, account_id, cycle_id)
           VALUES ($1, $2, $3)`,
          [s.ws.id, other.id, s.nov.id],
        ],
        [
          `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
           VALUES ($1, $2, $3, 100, '2026-11-25')`,
          [s.ws.id, s.parceira.id, s.nov.id],
        ],
      ];
      for (const [sql, params] of inserts) {
        expect(await dbError(s, sql, params), sql).toMatchObject({
          code: 'P0001',
          message: 'CYCLE_CLOSED',
        });
      }
    });

    it('mover lançamento do ciclo aberto para o fechado, ou do fechado para o aberto: P0001', async () => {
      const s = await setup();

      expect(
        await dbError(s, `UPDATE transactions SET cycle_id = $2 WHERE id = $1`, [
          s.openTx,
          s.nov.id,
        ]),
      ).toMatchObject({ code: 'P0001', message: 'CYCLE_CLOSED' });
      expect(
        await dbError(s, `UPDATE transactions SET cycle_id = $2 WHERE id = $1`, [
          s.closedTx,
          s.dec.id,
        ]),
      ).toMatchObject({ code: 'P0001', message: 'CYCLE_CLOSED' });
    });

    it('ciclo aberto continua aceitando escrita nas quatro tabelas', async () => {
      const s = await setup();

      const err = await asAppUser(s.ana.id, async (client) => {
        try {
          await client.query(`UPDATE transactions SET amount_cents = 1 WHERE id = $1`, [s.openTx]);
          await client.query(
            `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
             VALUES ($1, $2, $3, 1)`,
            [s.ws.id, s.openTx, s.parceira.id],
          );
          await client.query(
            `INSERT INTO account_statements (workspace_id, account_id, cycle_id)
             VALUES ($1, $2, $3)`,
            [s.ws.id, s.inter.id, s.dec.id],
          );
          await client.query(
            `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
             VALUES ($1, $2, $3, 100, '2026-12-20')`,
            [s.ws.id, s.parceira.id, s.dec.id],
          );
          await client.query(`DELETE FROM transactions WHERE id = $1`, [s.openTx]);
          return undefined;
        } catch (e) {
          return e;
        }
      });

      expect(err).toBeUndefined();
    });

    it('reabrir o ciclo (BE-057) volta a permitir escrita; fechar de novo (BE-056) bloqueia', async () => {
      const s = await setup();
      const post = async (action: 'reopen' | 'close') =>
        app.inject({
          method: 'POST',
          url: `/v1/workspaces/${s.ana.workspaceId}/cycles/${s.nov.id}/${action}`,
          headers: await login(s.ana),
        });
      const update = `UPDATE transactions SET amount_cents = 12345 WHERE id = $1`;

      expect((await post('reopen')).statusCode).toBe(200);
      expect(await dbError(s, update, [s.closedTx])).toBeUndefined();

      expect((await post('close')).statusCode).toBe(200);
      expect(await dbError(s, update, [s.closedTx])).toMatchObject({ message: 'CYCLE_CLOSED' });
    });

    it('o tradutor de erros mapeia o erro do gatilho para 409 CYCLE_CLOSED', async () => {
      const s = await setup();

      const err = await dbError(s, `DELETE FROM settlements WHERE id = $1`, [s.settlementId]);

      expect(translatePgError(err)).toMatchObject({ status: 409, code: 'CYCLE_CLOSED' });
    });

    it('as exceções mexem só em cycles: editar nome e notas do ciclo fechado continua valendo', async () => {
      const s = await setup();

      const res = await app.inject({
        method: 'PATCH',
        url: `/v1/workspaces/${s.ana.workspaceId}/cycles/${s.nov.id}`,
        headers: await login(s.ana),
        payload: { label: 'novembro', notes: 'conferido' },
      });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('assertCycleWritable', () => {
    const run = async (s: Setup, cycleId: string) =>
      asAppUser(s.ana.id, async (client) => {
        try {
          await assertCycleWritable(client, s.ws.id, cycleId);
          return undefined;
        } catch (e) {
          return e;
        }
      });

    it('aberto: passa; fechado: 409 CYCLE_CLOSED', async () => {
      const s = await setup();

      expect(await run(s, s.dec.id)).toBeUndefined();
      const err = await run(s, s.nov.id);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 409, code: 'CYCLE_CLOSED' });
    });

    it('ciclo que não existe no workspace: 422 INVALID_REFERENCE', async () => {
      const s = await setup();
      const bia = await makeRegisteredUser();
      const other = await makeCycle(
        { id: bia.workspaceId },
        { start_date: '2026-12-05', end_date: '2027-01-04' },
      );

      for (const id of [randomUUID(), other.id]) {
        expect(await run(s, id)).toMatchObject({
          status: 422,
          code: 'INVALID_REFERENCE',
          details: [{ field: 'cycle_id', issue: 'not_found' }],
        });
      }
    });

    it('trava o ciclo com FOR SHARE: um fechamento concorrente espera a escrita terminar', async () => {
      const s = await setup();

      const locked = await asAppUser(s.ana.id, async (client) => {
        await assertCycleWritable(client, s.ws.id, s.dec.id);
        const { rows } = await asOwner<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks l
             JOIN pg_class c ON c.oid = l.relation
            WHERE c.relname = 'cycles' AND l.mode = 'RowShareLock'`,
        );
        return rows[0]!.n;
      });

      expect(locked).toBeGreaterThan(0);
    });
  });
});
