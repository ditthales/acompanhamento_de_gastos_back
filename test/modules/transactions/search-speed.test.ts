import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import { makePerson, makeUser, makeWorkspace } from '../../helpers/factories.js';

/**
 * Dez anos de uso em cada um de dois espaços: 120 ciclos de 100 lançamentos, metade dividida com
 * outra pessoa, em 4 cartões (com as faturas antigas pagas) e 3 contas. O segundo espaço garante que
 * a medida inclui as linhas que o RLS descarta.
 */
async function tenYears(ws: { id: string }) {
  const person = await makePerson(ws, { name: 'Bia' });
  await asOwner(
    `INSERT INTO accounts (workspace_id, name, kind, closing_day, due_day)
     SELECT $1, 'Conta ' || i, CASE WHEN i <= 4 THEN 'credit_card' ELSE 'checking' END::account_kind,
            CASE WHEN i <= 4 THEN 3 END, CASE WHEN i <= 4 THEN 4 END
       FROM generate_series(1, 7) i`,
    [ws.id],
  );
  await asOwner(
    `INSERT INTO cycles (workspace_id, label, reference_month, start_date, end_date)
     SELECT $1, to_char(m, 'YYYY-MM'), m::date, m::date, (m + interval '1 month -1 day')::date
       FROM generate_series('2017-01-01'::timestamp, '2026-12-01', '1 month') m`,
    [ws.id],
  );
  await asOwnerUnguarded(
    `INSERT INTO account_statements (workspace_id, account_id, cycle_id, due_date, settled_at,
                                     settled_amount_cents)
     SELECT $1, a.id, c.id, c.start_date + 3, CASE WHEN c.start_date < '2026-10-01' THEN now() END,
            CASE WHEN c.start_date < '2026-10-01' THEN 100000 END
       FROM accounts a CROSS JOIN cycles c
      WHERE a.workspace_id = $1 AND c.workspace_id = $1 AND a.kind = 'credit_card'`,
    [ws.id],
  );
  await asOwnerUnguarded(
    `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description, amount_cents,
                               occurred_on)
     SELECT $1, c.id, 'expense', a.ids[1 + i % 7],
            (ARRAY['Padaria São João', 'Mercado', 'Farmácia', 'Uber para casa', 'Açaí',
                   'Restaurante', 'Conta de luz', 'Gasolina', 'Cinema', 'Livraria'])[1 + i % 10],
            1000 + i, c.start_date + i % 28
       FROM cycles c, generate_series(1, 100) i,
            (SELECT array_agg(id ORDER BY name) AS ids FROM accounts WHERE workspace_id = $1) a
      WHERE c.workspace_id = $1`,
    [ws.id],
  );
  await asOwnerUnguarded(
    `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
     SELECT $1, id, $2, 500 FROM transactions WHERE workspace_id = $1 AND amount_cents % 2 = 0`,
    [ws.id, person.id],
  );
}

describe('busca em todo o histórico (BE-160)', () => {
  let app: App;
  let user: { id: string };
  let ws: { id: string };

  beforeAll(async () => {
    await resetDb();
    user = await makeUser();
    ws = await makeWorkspace(user);
    await tenYears(ws);
    await tenYears(await makeWorkspace(await makeUser(), 'Outro'));
    await asOwner('ANALYZE transactions, transaction_shares, account_statements, cycles, accounts');
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it.each([
    ['acai', 1200],
    ['sao joao', 1200],
    ['nada com este nome', 0],
    ['a', 12000],
  ])('12 mil lançamentos, q=%s, sem ciclo: até 200 ms', async (q, count) => {
    const headers = await login(user);
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      const res = await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${ws.id}/transactions?q=${encodeURIComponent(q)}`,
        headers,
      });
      times.push(performance.now() - start);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<{ totals: { count: number } }>().totals.count).toBe(count);
    }
    // A melhor de 5: o que a consulta custa, sem as pausas de uma máquina ocupada.
    expect(Math.min(...times)).toBeLessThan(200);
  });
});
