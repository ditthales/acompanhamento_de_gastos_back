import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import { makeAccount, makeCycle, makeRegisteredUser } from '../../helpers/factories.js';

// Falha forçada na geração de parcelas, depois do ciclo, das faturas e dos recorrentes.
vi.mock('../../../src/modules/installments/sync.js', () => ({
  syncInstallments: vi.fn(() => Promise.reject(new Error('falha forçada'))),
}));

describe('POST {ws}/cycles (BE-052): tudo ou nada', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it('falha na geração: nenhum ciclo nem fatura criados, e o atual continua aberto', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await makeAccount(ws, { kind: 'credit_card', closing_day: 3, due_day: 10 });
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });

    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ana.workspaceId}/cycles`,
      headers: await login(ana),
      payload: { reference_month: '2027-01-01', status: 'open', close_current: true },
    });

    expect(res.statusCode).toBe(500);
    const cycles = await asOwner<{ id: string; status: string }>(
      `SELECT id, status::text FROM cycles WHERE workspace_id = $1`,
      [ws.id],
    );
    expect(cycles.rows).toEqual([{ id: dec.id, status: 'open' }]);
    const statements = await asOwner(`SELECT 1 FROM account_statements WHERE workspace_id = $1`, [
      ws.id,
    ]);
    expect(statements.rowCount).toBe(0);
  });
});
