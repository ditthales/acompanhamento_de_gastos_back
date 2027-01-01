import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../../helpers/factories.js';

interface AccountBody {
  id: string;
  archived_at: string | null;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string; [k: string]: unknown }[] };
}

describe('DELETE {ws}/accounts/{id} (BE-034)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const archive = async (user: { id: string }, workspaceId: string, accountId: string) =>
    app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${workspaceId}/accounts/${accountId}`,
      headers: await login(user),
    });

  const archivedAt = async (accountId: string) => {
    const { rows } = await asOwner<{ archived_at: Date | null }>(
      `SELECT archived_at FROM accounts WHERE id = $1`,
      [accountId],
    );
    return rows[0]!.archived_at;
  };

  /** Parcelamento direto no banco (o módulo de parcelamentos é do M5). */
  const makePlan = async (
    workspaceId: string,
    accountId: string,
    plan: { first: string; count: number; cancelled?: boolean },
  ) => {
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO installment_plans (workspace_id, account_id, description,
                                      installment_amount_cents, installments_count,
                                      first_reference_month, cancelled_at)
       VALUES ($1, $2, 'Geladeira', 10000, $3, $4, CASE WHEN $5 THEN now() END)
       RETURNING id`,
      [workspaceId, accountId, plan.count, plan.first, plan.cancelled ?? false],
    );
    return rows[0]!.id;
  };

  /** Recorrente direto no banco (o módulo de recorrentes é do M5). */
  const makeRecurring = async (
    workspaceId: string,
    accountId: string,
    rec: { starts: string; ends?: string | null; archived?: boolean },
  ) => {
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO recurring_templates (workspace_id, type, description, amount_cents, account_id,
                                        starts_on_month, ends_on_month, archived_at)
       VALUES ($1, 'expense', 'Streaming', 3990, $2, $3, $4, CASE WHEN $5 THEN now() END)
       RETURNING id`,
      [workspaceId, accountId, rec.starts, rec.ends ?? null, rec.archived ?? false],
    );
    return rows[0]!.id;
  };

  /** Ciclo aberto de dezembro/2026: o "mês atual" dos testes é 2026-12-01. */
  const openDecember = (workspaceId: string) =>
    makeCycle(
      { id: workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' },
    );

  // Teste 1 da issue
  it('conta sem nada: 204 e some da lista', async () => {
    const ana = await makeRegisteredUser();
    const conta = await makeAccount({ id: ana.workspaceId }, { name: 'Caixa' });

    const res = await archive(ana, ana.workspaceId, conta.id);

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await archivedAt(conta.id)).not.toBeNull();

    const list = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/accounts`,
      headers: await login(ana),
    });
    expect(list.json<{ items: AccountBody[] }>().items.map((a) => a.id)).not.toContain(conta.id);
  });

  it('lançamentos antigos não impedem e continuam apontando para a conta', async () => {
    const ana = await makeRegisteredUser();
    const cycle = await openDecember(ana.workspaceId);
    const conta = await makeAccount({ id: ana.workspaceId });
    const t = await makeTransaction({ id: ana.workspaceId }, { cycle, account_id: conta.id });

    expect((await archive(ana, ana.workspaceId, conta.id)).statusCode).toBe(204);
    const { rows } = await asOwner<{ account_id: string }>(
      `SELECT account_id FROM transactions WHERE id = $1`,
      [t.id],
    );
    expect(rows).toEqual([{ account_id: conta.id }]);
  });

  // Teste 2 da issue
  it('parcelamento ativo: 422 account_has_active_installments com o id, e nada muda', async () => {
    const ana = await makeRegisteredUser();
    await openDecember(ana.workspaceId);
    const conta = await makeAccount({ id: ana.workspaceId }, { kind: 'credit_card' });
    // nov/2026 a jan/2027: ainda tem parcela em dez e jan
    const plan = await makePlan(ana.workspaceId, conta.id, { first: '2026-11-01', count: 3 });

    const res = await archive(ana, ana.workspaceId, conta.id);

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.code).toBe('BUSINESS_RULE');
    expect(res.json<ErrorBody>().error.details).toEqual([
      { issue: 'account_has_active_installments', installment_plan_ids: [plan] },
    ]);
    expect(await archivedAt(conta.id)).toBeNull();
  });

  it('parcelamento cuja última parcela é no mês atual ainda bloqueia', async () => {
    const ana = await makeRegisteredUser();
    await openDecember(ana.workspaceId);
    const conta = await makeAccount({ id: ana.workspaceId });
    await makePlan(ana.workspaceId, conta.id, { first: '2026-10-01', count: 3 });

    expect((await archive(ana, ana.workspaceId, conta.id)).statusCode).toBe(422);
  });

  // Teste 3 da issue
  it('plano já terminado ou cancelado: 204', async () => {
    const ana = await makeRegisteredUser();
    await openDecember(ana.workspaceId);
    const conta = await makeAccount({ id: ana.workspaceId });
    // set/2026 a nov/2026: terminou antes de dezembro
    await makePlan(ana.workspaceId, conta.id, { first: '2026-09-01', count: 3 });
    await makePlan(ana.workspaceId, conta.id, { first: '2026-12-01', count: 10, cancelled: true });

    expect((await archive(ana, ana.workspaceId, conta.id)).statusCode).toBe(204);
    expect(await archivedAt(conta.id)).not.toBeNull();
  });

  // Teste 4 da issue
  it('recorrente ativo: 422 account_has_active_recurring com os ids', async () => {
    const ana = await makeRegisteredUser();
    await openDecember(ana.workspaceId);
    const conta = await makeAccount({ id: ana.workspaceId });
    const semFim = await makeRecurring(ana.workspaceId, conta.id, { starts: '2026-01-01' });
    const ateJaneiro = await makeRecurring(ana.workspaceId, conta.id, {
      starts: '2026-06-01',
      ends: '2027-01-01',
    });

    const res = await archive(ana, ana.workspaceId, conta.id);

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([
      { issue: 'account_has_active_recurring', recurring_template_ids: [semFim, ateJaneiro] },
    ]);
    expect(await archivedAt(conta.id)).toBeNull();
  });

  it('recorrente terminado ou arquivado: 204', async () => {
    const ana = await makeRegisteredUser();
    await openDecember(ana.workspaceId);
    const conta = await makeAccount({ id: ana.workspaceId });
    await makeRecurring(ana.workspaceId, conta.id, { starts: '2026-01-01', ends: '2026-11-01' });
    await makeRecurring(ana.workspaceId, conta.id, { starts: '2026-01-01', archived: true });

    expect((await archive(ana, ana.workspaceId, conta.id)).statusCode).toBe(204);
  });

  it('parcelamento e recorrente juntos: o parcelamento é informado primeiro', async () => {
    const ana = await makeRegisteredUser();
    await openDecember(ana.workspaceId);
    const conta = await makeAccount({ id: ana.workspaceId });
    await makePlan(ana.workspaceId, conta.id, { first: '2026-12-01', count: 2 });
    await makeRecurring(ana.workspaceId, conta.id, { starts: '2026-01-01' });

    const res = await archive(ana, ana.workspaceId, conta.id);

    expect(res.json<ErrorBody>().error.details?.[0]?.issue).toBe('account_has_active_installments');
  });

  it('sem ciclo aberto, o mês atual é o do relógio: plano de 2100 bloqueia, de 2000 não', async () => {
    const ana = await makeRegisteredUser();
    const futuro = await makeAccount({ id: ana.workspaceId });
    const passado = await makeAccount({ id: ana.workspaceId });
    await makePlan(ana.workspaceId, futuro.id, { first: '2100-01-01', count: 1 });
    await makePlan(ana.workspaceId, passado.id, { first: '2000-01-01', count: 12 });

    expect((await archive(ana, ana.workspaceId, futuro.id)).statusCode).toBe(422);
    expect((await archive(ana, ana.workspaceId, passado.id)).statusCode).toBe(204);
  });

  // Teste 5 da issue
  it('cartão: fatura vazia de ciclo planned é apagada; a do open e a planned com lançamento ficam', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const open = await openDecember(ana.workspaceId);
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const fev = await makeCycle(ws, { start_date: '2027-02-05', end_date: '2027-03-04' });
    const created = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ana.workspaceId}/accounts`,
      headers: await login(ana),
      payload: { name: 'Inter', kind: 'credit_card', closing_day: 3, due_day: 10 },
    });
    const inter = created.json<AccountBody>();
    await makeTransaction(ws, { cycle: open, account_id: inter.id });
    await makeTransaction(ws, { cycle: fev, account_id: inter.id });
    // lançamento excluído não conta: a fatura de janeiro continua vazia
    await makeTransaction(ws, { cycle: jan, account_id: inter.id, deleted: true });

    const res = await archive(ana, ana.workspaceId, inter.id);

    expect(res.statusCode).toBe(204);
    const { rows } = await asOwner<{ cycle_id: string }>(
      `SELECT cycle_id FROM account_statements WHERE account_id = $1`,
      [inter.id],
    );
    expect(rows.map((r) => r.cycle_id).sort()).toEqual([open.id, fev.id].sort());
  });

  // Teste 6 da issue
  it('arquivar de novo: 204 e mantém o archived_at original', async () => {
    const ana = await makeRegisteredUser();
    const conta = await makeAccount({ id: ana.workspaceId });
    await archive(ana, ana.workspaceId, conta.id);
    const first = await archivedAt(conta.id);

    const res = await archive(ana, ana.workspaceId, conta.id);

    expect(res.statusCode).toBe(204);
    expect(await archivedAt(conta.id)).toEqual(first);
  });

  it('id inválido na URL: 400', async () => {
    const ana = await makeRegisteredUser();

    expect((await archive(ana, ana.workspaceId, 'abc')).statusCode).toBe(400);
  });

  it('conta inexistente ou de outro workspace: 404 NOT_FOUND e nada muda', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const alheia = await makeAccount({ id: bia.workspaceId });

    for (const id of [randomUUID(), alheia.id]) {
      const res = await archive(ana, ana.workspaceId, id);
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    }
    expect(await archivedAt(alheia.id)).toBeNull();
  });

  it('editor arquiva; viewer: 403 FORBIDDEN; não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    const caio = await makeUser();
    const dani = await makeRegisteredUser();
    await addMember({ id: ana.workspaceId }, bia, 'editor');
    await addMember({ id: ana.workspaceId }, caio, 'viewer');
    const a = await makeAccount({ id: ana.workspaceId });
    const b = await makeAccount({ id: ana.workspaceId });

    expect((await archive(bia, ana.workspaceId, a.id)).statusCode).toBe(204);

    const viewer = await archive(caio, ana.workspaceId, b.id);
    expect(viewer.statusCode).toBe(403);
    expect(viewer.json<ErrorBody>().error.code).toBe('FORBIDDEN');

    const outsider = await archive(dani, ana.workspaceId, b.id);
    expect(outsider.statusCode).toBe(404);
    expect(outsider.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');

    expect(await archivedAt(b.id)).toBeNull();
  });
});
