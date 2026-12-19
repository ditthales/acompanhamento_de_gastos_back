import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.js';
import { buildTestApp, login } from '../helpers/app.js';
import { asOwner, resetDb, asOwnerUnguarded } from '../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
  type TestCycle,
} from '../helpers/factories.js';

interface AccountBody {
  id: string;
  name: string;
  kind: string;
  institution: string | null;
  closing_day: number | null;
  due_day: number | null;
  credit_limit_cents: number | null;
  color: string | null;
  sort_order: number;
  archived_at: string | null;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

interface Statement {
  cycle_id: string;
  closing_date: string;
  due_date: string | null;
}

describe('PATCH {ws}/accounts/{id} (BE-033)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const patch = async (
    user: { id: string },
    workspaceId: string,
    accountId: string,
    payload: unknown,
  ) =>
    app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${workspaceId}/accounts/${accountId}`,
      headers: await login(user),
      payload: payload as Record<string, unknown>,
    });

  /** Cadastra pela API, para o cartão ganhar as faturas como em produção (BE-031). */
  const createAccount = async (user: { id: string }, workspaceId: string, payload: unknown) => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/accounts`,
      headers: await login(user),
      payload: payload as Record<string, unknown>,
    });
    expect(res.statusCode).toBe(201);
    return res.json<AccountBody>();
  };

  const statementsOf = async (accountId: string) => {
    const { rows } = await asOwner<Statement>(
      `SELECT s.cycle_id, s.closing_date::text, s.due_date::text
         FROM account_statements s JOIN cycles c ON c.id = s.cycle_id
        WHERE s.account_id = $1 ORDER BY c.start_date`,
      [accountId],
    );
    return rows;
  };

  const accountRow = async (accountId: string) => {
    const { rows } = await asOwner<{ kind: string; due_day: number | null; color: string | null }>(
      `SELECT kind::text, due_day, color FROM accounts WHERE id = $1`,
      [accountId],
    );
    return rows[0];
  };

  /** Ciclo fechado (nov), aberto (dez) e planejado (jan), como na planilha. */
  const threeCycles = async (workspaceId: string) => {
    const ws = { id: workspaceId };
    const closed = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    });
    const open = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const planned = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    return { closed, open, planned };
  };

  /** Fatura de ciclo fechado, gravada direto (o POST não cria fatura em ciclo `closed`). */
  const closedStatement = async (
    workspaceId: string,
    accountId: string,
    cycle: TestCycle,
    paid = false,
  ) => {
    await asOwnerUnguarded(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date,
                                       settled_at, settled_amount_cents)
       VALUES ($1, $2, $3, '2026-12-03', '2026-12-10',
               CASE WHEN $4 THEN now() END, CASE WHEN $4 THEN 0 END)`,
      [workspaceId, accountId, cycle.id, paid],
    );
  };

  const INTER = {
    name: 'Inter',
    kind: 'credit_card',
    institution: 'Banco Inter',
    closing_day: 3,
    due_day: 10,
    color: '#FF7A00',
  };

  // Teste 1 da issue
  it('troca só a cor: 200 com a cor nova e o resto como estava', async () => {
    const ana = await makeRegisteredUser();
    const inter = await createAccount(ana, ana.workspaceId, INTER);

    const res = await patch(ana, ana.workspaceId, inter.id, { color: '#00A868' });

    expect(res.statusCode).toBe(200);
    expect(res.json<AccountBody>()).toEqual({ ...inter, color: '#00A868' });
    expect((await accountRow(inter.id))?.color).toBe('#00A868');
  });

  it('edita vários campos; null apaga os opcionais; nome perde os espaços das pontas', async () => {
    const ana = await makeRegisteredUser();
    const inter = await createAccount(ana, ana.workspaceId, {
      ...INTER,
      credit_limit_cents: 800000,
    });

    const res = await patch(ana, ana.workspaceId, inter.id, {
      name: '  Inter Black  ',
      institution: null,
      credit_limit_cents: null,
      color: null,
      sort_order: 3,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json<AccountBody>()).toEqual({
      ...inter,
      name: 'Inter Black',
      institution: null,
      credit_limit_cents: null,
      color: null,
      sort_order: 3,
    });
  });

  it('corpo vazio: 200 com a conta como está', async () => {
    const ana = await makeRegisteredUser();
    const inter = await createAccount(ana, ana.workspaceId, INTER);

    const res = await patch(ana, ana.workspaceId, inter.id, {});

    expect(res.statusCode).toBe(200);
    expect(res.json<AccountBody>()).toEqual(inter);
  });

  // Teste 2 da issue
  it('cartão sem lançamentos vira checking: 200; perde as faturas dos ciclos não fechados', async () => {
    const ana = await makeRegisteredUser();
    const { closed } = await threeCycles(ana.workspaceId);
    const inter = await createAccount(ana, ana.workspaceId, INTER);
    await closedStatement(ana.workspaceId, inter.id, closed);
    expect(await statementsOf(inter.id)).toHaveLength(3);

    const res = await patch(ana, ana.workspaceId, inter.id, { kind: 'checking' });

    expect(res.statusCode).toBe(200);
    expect(res.json<AccountBody>().kind).toBe('checking');
    expect((await statementsOf(inter.id)).map((s) => s.cycle_id)).toEqual([closed.id]);
  });

  it('cartão com 1 lançamento vira checking: 422 account_has_transactions e nada muda', async () => {
    const ana = await makeRegisteredUser();
    const { open } = await threeCycles(ana.workspaceId);
    const inter = await createAccount(ana, ana.workspaceId, INTER);
    await makeTransaction({ id: ana.workspaceId }, { cycle: open, account_id: inter.id });
    const before = await statementsOf(inter.id);

    const res = await patch(ana, ana.workspaceId, inter.id, { kind: 'checking' });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.code).toBe('BUSINESS_RULE');
    expect(res.json<ErrorBody>().error.details).toEqual([{ issue: 'account_has_transactions' }]);
    expect((await accountRow(inter.id))?.kind).toBe('credit_card');
    expect(await statementsOf(inter.id)).toEqual(before);
  });

  it('lançamento excluído também conta: 422 account_has_transactions', async () => {
    const ana = await makeRegisteredUser();
    const { open } = await threeCycles(ana.workspaceId);
    const inter = await createAccount(ana, ana.workspaceId, INTER);
    await makeTransaction(
      { id: ana.workspaceId },
      { cycle: open, account_id: inter.id, deleted: true },
    );

    const res = await patch(ana, ana.workspaceId, inter.id, { kind: 'loan' });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details?.[0]?.issue).toBe('account_has_transactions');
  });

  it('checking com lançamentos vira credit_card: 422 account_has_transactions', async () => {
    const ana = await makeRegisteredUser();
    const { open } = await threeCycles(ana.workspaceId);
    const conta = await makeAccount({ id: ana.workspaceId }, { kind: 'checking' });
    await makeTransaction({ id: ana.workspaceId }, { cycle: open, account_id: conta.id });

    const res = await patch(ana, ana.workspaceId, conta.id, {
      kind: 'credit_card',
      due_day: 10,
    });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details?.[0]?.issue).toBe('account_has_transactions');
    expect(await statementsOf(conta.id)).toEqual([]);
  });

  it('trocar kind entre tipos que não são cartão é livre, mesmo com lançamentos', async () => {
    const ana = await makeRegisteredUser();
    const { open } = await threeCycles(ana.workspaceId);
    const conta = await makeAccount({ id: ana.workspaceId }, { kind: 'checking' });
    await makeTransaction({ id: ana.workspaceId }, { cycle: open, account_id: conta.id });

    const res = await patch(ana, ana.workspaceId, conta.id, { kind: 'loan' });

    expect(res.statusCode).toBe(200);
    expect(res.json<AccountBody>().kind).toBe('loan');
  });

  it('kind igual ao atual não confere lançamentos: 200', async () => {
    const ana = await makeRegisteredUser();
    const { open } = await threeCycles(ana.workspaceId);
    const inter = await createAccount(ana, ana.workspaceId, INTER);
    await makeTransaction({ id: ana.workspaceId }, { cycle: open, account_id: inter.id });

    const res = await patch(ana, ana.workspaceId, inter.id, {
      kind: 'credit_card',
      color: '#000000',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json<AccountBody>().color).toBe('#000000');
  });

  // Teste 3 da issue
  it('checking vira credit_card sem due_day (e sem ter): 400 em due_day', async () => {
    const ana = await makeRegisteredUser();
    const conta = await makeAccount({ id: ana.workspaceId }, { kind: 'checking' });

    const res = await patch(ana, ana.workspaceId, conta.id, { kind: 'credit_card' });

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'due_day', issue: 'required for credit_card' },
    ]);
    expect((await accountRow(conta.id))?.kind).toBe('checking');
  });

  it('apagar o due_day de um cartão: 400 em due_day', async () => {
    const ana = await makeRegisteredUser();
    const inter = await createAccount(ana, ana.workspaceId, INTER);

    const res = await patch(ana, ana.workspaceId, inter.id, { due_day: null });

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.details?.map((d) => d.field)).toEqual(['due_day']);
    expect((await accountRow(inter.id))?.due_day).toBe(10);
  });

  it('conta que já tem due_day vira cartão sem mandar due_day: 200 e ganha as faturas', async () => {
    const ana = await makeRegisteredUser();
    const { open, planned } = await threeCycles(ana.workspaceId);
    const loja = await makeAccount(
      { id: ana.workspaceId },
      { kind: 'other', closing_day: 3, due_day: 10 },
    );

    const res = await patch(ana, ana.workspaceId, loja.id, { kind: 'credit_card' });

    expect(res.statusCode).toBe(200);
    expect(await statementsOf(loja.id)).toEqual([
      { cycle_id: open.id, closing_date: '2027-01-03', due_date: '2027-01-10' },
      { cycle_id: planned.id, closing_date: '2027-02-03', due_date: '2027-02-10' },
    ]);
  });

  it('checking vira credit_card com due_day: faturas nos ciclos open e planned, não no closed', async () => {
    const ana = await makeRegisteredUser();
    const { open, planned } = await threeCycles(ana.workspaceId);
    const conta = await makeAccount({ id: ana.workspaceId }, { kind: 'checking' });

    const res = await patch(ana, ana.workspaceId, conta.id, {
      kind: 'credit_card',
      due_day: 2,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json<AccountBody>()).toMatchObject({ kind: 'credit_card', due_day: 2 });
    expect(await statementsOf(conta.id)).toEqual([
      { cycle_id: open.id, closing_date: '2027-01-04', due_date: '2027-02-02' },
      { cycle_id: planned.id, closing_date: '2027-02-04', due_date: '2027-03-02' },
    ]);
  });

  // Teste 4 da issue
  it('due_day 10 → 15: a fatura do ciclo open passa a vencer dia 15; closed e paga não mudam', async () => {
    const ana = await makeRegisteredUser();
    const { closed, open, planned } = await threeCycles(ana.workspaceId);
    const inter = await createAccount(ana, ana.workspaceId, INTER);
    await closedStatement(ana.workspaceId, inter.id, closed);
    await asOwner(
      `UPDATE account_statements SET settled_at = now(), settled_amount_cents = 0
        WHERE account_id = $1 AND cycle_id = $2`,
      [inter.id, planned.id],
    );

    const res = await patch(ana, ana.workspaceId, inter.id, { due_day: 15 });

    expect(res.statusCode).toBe(200);
    expect(res.json<AccountBody>().due_day).toBe(15);
    expect(await statementsOf(inter.id)).toEqual([
      { cycle_id: closed.id, closing_date: '2026-12-03', due_date: '2026-12-10' },
      { cycle_id: open.id, closing_date: '2027-01-03', due_date: '2027-01-15' },
      { cycle_id: planned.id, closing_date: '2027-02-03', due_date: '2027-02-10' },
    ]);
  });

  it('closing_day muda: fechamento e vencimento das faturas abertas são recalculados', async () => {
    const ana = await makeRegisteredUser();
    const { closed, open, planned } = await threeCycles(ana.workspaceId);
    const inter = await createAccount(ana, ana.workspaceId, INTER);
    await closedStatement(ana.workspaceId, inter.id, closed);

    const res = await patch(ana, ana.workspaceId, inter.id, { closing_day: 28, due_day: 5 });

    expect(res.statusCode).toBe(200);
    expect(await statementsOf(inter.id)).toEqual([
      { cycle_id: closed.id, closing_date: '2026-12-03', due_date: '2026-12-10' },
      { cycle_id: open.id, closing_date: '2026-12-28', due_date: '2027-01-05' },
      { cycle_id: planned.id, closing_date: '2027-01-28', due_date: '2027-02-05' },
    ]);
  });

  it('closing_day: null: fechamento volta para o fim do ciclo', async () => {
    const ana = await makeRegisteredUser();
    const { open } = await threeCycles(ana.workspaceId);
    const inter = await createAccount(ana, ana.workspaceId, INTER);

    await patch(ana, ana.workspaceId, inter.id, { closing_day: null });

    expect((await statementsOf(inter.id)).find((s) => s.cycle_id === open.id)).toEqual({
      cycle_id: open.id,
      closing_date: '2027-01-04',
      due_date: '2027-01-10',
    });
  });

  // Teste 5 da issue
  it('archived: false desarquiva', async () => {
    const ana = await makeRegisteredUser();
    const conta = await makeAccount({ id: ana.workspaceId }, { name: 'Caixa', archived: true });

    const res = await patch(ana, ana.workspaceId, conta.id, { archived: false });

    expect(res.statusCode).toBe(200);
    expect(res.json<AccountBody>().archived_at).toBeNull();

    const list = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ana.workspaceId}/accounts`,
      headers: await login(ana),
    });
    expect(list.json<{ items: AccountBody[] }>().items.map((a) => a.id)).toContain(conta.id);
  });

  it('desarquivar com outra ativa de mesmo nome: 409 DUPLICATE_NAME', async () => {
    const ana = await makeRegisteredUser();
    await makeAccount({ id: ana.workspaceId }, { name: 'Inter' });
    const old = await makeAccount({ id: ana.workspaceId }, { name: 'INTER', archived: true });

    const res = await patch(ana, ana.workspaceId, old.id, { archived: false });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('DUPLICATE_NAME');
    expect(res.json<ErrorBody>().error.details).toEqual([{ field: 'name', issue: 'taken' }]);
  });

  it('renomear para o nome de outra ativa (outra caixa): 409 DUPLICATE_NAME', async () => {
    const ana = await makeRegisteredUser();
    await makeAccount({ id: ana.workspaceId }, { name: 'Nubank' });
    const conta = await makeAccount({ id: ana.workspaceId }, { name: 'Inter' });

    const res = await patch(ana, ana.workspaceId, conta.id, { name: 'NUBANK' });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('DUPLICATE_NAME');
  });

  it.each([
    ['archived: true', { archived: true }, 'archived'],
    ['campo desconhecido', { archived_at: null }, 'archived_at'],
    ['id no corpo', { id: randomUUID() }, 'id'],
    ['nome null', { name: null }, 'name'],
    ['nome vazio', { name: '  ' }, 'name'],
    ['kind null', { kind: null }, 'kind'],
    ['kind desconhecido', { kind: 'savings' }, 'kind'],
    ['due_day 32', { due_day: 32 }, 'due_day'],
    ['closing_day 0', { closing_day: 0 }, 'closing_day'],
    ['limite negativo', { credit_limit_cents: -1 }, 'credit_limit_cents'],
    ['cor inválida', { color: 'laranja' }, 'color'],
    ['sort_order null', { sort_order: null }, 'sort_order'],
  ])('%s: 400 VALIDATION_ERROR', async (_label, payload, field) => {
    const ana = await makeRegisteredUser();
    const conta = await makeAccount({ id: ana.workspaceId });

    const res = await patch(ana, ana.workspaceId, conta.id, payload);

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    expect(res.json<ErrorBody>().error.details?.map((d) => d.field)).toEqual([field]);
  });

  it('id inválido na URL: 400', async () => {
    const ana = await makeRegisteredUser();

    const res = await patch(ana, ana.workspaceId, 'abc', { color: '#000000' });

    expect(res.statusCode).toBe(400);
  });

  it('conta inexistente: 404 NOT_FOUND (também com corpo vazio)', async () => {
    const ana = await makeRegisteredUser();

    for (const payload of [{ color: '#000000' }, {}]) {
      const res = await patch(ana, ana.workspaceId, randomUUID(), payload);
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    }
  });

  it('conta de outro workspace: 404 NOT_FOUND e nada muda', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeRegisteredUser();
    const conta = await makeAccount({ id: bia.workspaceId }, { color: '#111111' });

    const res = await patch(ana, ana.workspaceId, conta.id, { color: '#000000' });

    expect(res.statusCode).toBe(404);
    expect((await accountRow(conta.id))?.color).toBe('#111111');
  });

  it('editor consegue editar; viewer: 403 FORBIDDEN; não membro: 404 WORKSPACE_NOT_FOUND', async () => {
    const ana = await makeRegisteredUser();
    const bia = await makeUser();
    const caio = await makeUser();
    const dani = await makeRegisteredUser();
    await addMember({ id: ana.workspaceId }, bia, 'editor');
    await addMember({ id: ana.workspaceId }, caio, 'viewer');
    const conta = await makeAccount({ id: ana.workspaceId });

    expect((await patch(bia, ana.workspaceId, conta.id, { color: '#222222' })).statusCode).toBe(
      200,
    );

    const viewer = await patch(caio, ana.workspaceId, conta.id, { color: '#333333' });
    expect(viewer.statusCode).toBe(403);
    expect(viewer.json<ErrorBody>().error.code).toBe('FORBIDDEN');

    const outsider = await patch(dani, ana.workspaceId, conta.id, { color: '#444444' });
    expect(outsider.statusCode).toBe(404);
    expect(outsider.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');

    expect((await accountRow(conta.id))?.color).toBe('#222222');
  });
});
