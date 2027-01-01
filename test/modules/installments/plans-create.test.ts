import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCategory,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
  makeUser,
} from '../../helpers/factories.js';

interface Plan {
  id: string;
  description: string;
  account_id: string;
  account_name: string;
  category_id: string | null;
  split_rule_id: string | null;
  installment_amount_cents: number;
  installments_count: number;
  first_reference_month: string;
  last_reference_month: string;
  total_amount_cents: number | null;
  purchase_date: string | null;
  cancelled_at: string | null;
  status: {
    reference_month: string;
    state: string;
    current_number: number | null;
    remaining: number;
    outstanding_cents: number;
    my_ratio: number;
    my_installment_cents: number;
    my_outstanding_cents: number;
    responsibility: string;
  };
}

interface Created {
  plan: Plan;
  generated_transactions: number;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

interface InstallmentRow {
  id: string;
  cycle_id: string;
  installment_number: number;
  amount_cents: number;
  description: string;
  account_id: string;
  category_id: string | null;
  split_rule_id: string | null;
  occurred_on: string;
  due_date: string | null;
  settled_at: Date | null;
}

describe('POST {ws}/installment-plans (BE-081)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /**
   * Ciclos (dia 5 ao dia 4): nov-26 fechado, dez-26 aberto, jan-27 planejado. Cartão Inter (fecha
   * dia 3, vence dia 10), empréstimo "Nu empréstimo" (vence dia 15), conta arquivada. Categoria
   * Eletrônicos, uma de receita e uma arquivada. Regra "Casal" (eu 60%, Parceira 40%) e
   * "100% Mãe".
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
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const inter = await makeAccount(ws, {
      name: 'Inter',
      kind: 'credit_card',
      closing_day: 3,
      due_day: 10,
    });
    const loan = await makeAccount(ws, { name: 'Nu empréstimo', kind: 'loan', due_day: 15 });
    const oldAccount = await makeAccount(ws, { name: 'Antiga', archived: true });
    const eletronicos = await makeCategory(ws, { name: 'Eletrônicos', code: 'ZEL' });
    const salario = await makeCategory(ws, { name: 'Salário', code: 'ZSA', scope: 'income' });
    const oldCategory = await makeCategory(ws, { name: 'Velha', code: 'ZVE', archived: true });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    const me = (
      await asOwner<{ id: string }>('SELECT id FROM people WHERE workspace_id = $1 AND is_self', [
        ws.id,
      ])
    ).rows[0]!;
    const casal = await makeSplitRule(ws, {
      name: 'Casal',
      method: 'percent',
      participants: [
        { person_id: me.id, percent: 60 },
        { person_id: parceira.id, percent: 40 },
      ],
    });
    const soMae = await makeSplitRule(ws, {
      name: '100% Mãe',
      method: 'percent',
      participants: [{ person_id: mae.id, percent: 100 }],
    });
    return {
      ana,
      ws,
      nov,
      dec,
      jan,
      inter,
      loan,
      oldAccount,
      eletronicos,
      salario,
      oldCategory,
      parceira,
      casal,
      soMae,
    };
  };

  const post = async (user: { id: string }, wsId: string, body: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${wsId}/installment-plans`,
      headers: await login(user),
      payload: body as Record<string, unknown>,
    });

  const installments = async (planId: string) =>
    (
      await asOwner<InstallmentRow>(
        `SELECT id, cycle_id, installment_number, amount_cents, description, account_id,
                category_id, split_rule_id, occurred_on::text, due_date::text, settled_at
           FROM transactions
          WHERE installment_plan_id = $1 AND deleted_at IS NULL
          ORDER BY installment_number`,
        [planId],
      )
    ).rows;

  const sharesOf = async (transactionId: string) =>
    (
      await asOwner<{ person_id: string; amount_cents: number }>(
        'SELECT person_id, amount_cents FROM transaction_shares WHERE transaction_id = $1',
        [transactionId],
      )
    ).rows;

  it('compra antiga (exemplo da especificação): 12x, na 6ª em dez/26, só o total', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      description: 'Notebook',
      account_id: s.inter.id,
      category_id: s.eletronicos.id,
      installments_count: 12,
      total_amount_cents: 336751,
      current_installment: 6,
      current_reference_month: '2026-12-01',
      purchase_date: '2026-07-02',
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<Created>();
    expect(res.headers.location).toBe(
      `/v1/workspaces/${s.ws.id}/installment-plans/${body.plan.id}`,
    );
    expect(body).toEqual({
      plan: {
        id: expect.any(String) as string,
        type: 'expense',
        description: 'Notebook',
        account_id: s.inter.id,
        account_name: 'Inter',
        counterparty_person_id: null,
        counterparty_person_name: null,
        due_day: null,
        category_id: s.eletronicos.id,
        split_rule_id: null,
        shares: [],
        installment_amount_cents: 28062,
        first_installment_amount_cents: 28069,
        installments_count: 12,
        first_reference_month: '2026-07-01',
        last_reference_month: '2027-06-01',
        total_amount_cents: 336751,
        purchase_date: '2026-07-02',
        cancelled_at: null,
        status: {
          reference_month: '2026-12-01',
          state: 'active',
          current_number: 6,
          remaining: 6,
          outstanding_cents: 168372,
          my_ratio: 1,
          my_installment_cents: 28062,
          my_outstanding_cents: 168372,
          responsibility: 'mine',
        },
      },
      generated_transactions: 2,
    });

    // Parcelas 6 e 7 nos ciclos dez-26 e jan-27; nov-26 (fechado, seria a 5) não recebe.
    expect(await installments(body.plan.id)).toEqual([
      expect.objectContaining({
        cycle_id: s.dec.id,
        installment_number: 6,
        amount_cents: 28062,
        description: 'Notebook',
        category_id: s.eletronicos.id,
        occurred_on: '2026-12-05',
        due_date: null,
        settled_at: null,
      }),
      expect.objectContaining({ cycle_id: s.jan.id, installment_number: 7, amount_cents: 28062 }),
    ]);
  });

  it('compra nova: 1ª parcela no mês do ciclo aberto, com a data da compra', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      description: 'Geladeira',
      account_id: s.inter.id,
      installments_count: 3,
      installment_amount_cents: 100000,
      first_reference_month: '2026-12-01',
      purchase_date: '2026-12-08',
    });

    expect(res.statusCode).toBe(201);
    const { plan, generated_transactions } = res.json<Created>();
    expect(generated_transactions).toBe(2);
    expect(plan).toMatchObject({
      installment_amount_cents: 100000,
      total_amount_cents: null,
      first_reference_month: '2026-12-01',
      last_reference_month: '2027-02-01',
      status: { state: 'active', current_number: 1, remaining: 2, outstanding_cents: 200000 },
    });
    expect(await installments(plan.id)).toEqual([
      expect.objectContaining({
        cycle_id: s.dec.id,
        installment_number: 1,
        occurred_on: '2026-12-08',
      }),
      expect.objectContaining({
        cycle_id: s.jan.id,
        installment_number: 2,
        occurred_on: '2027-01-05',
      }),
    ]);
  });

  it('a parcela do mês aparece na fatura do cartão e nas categorias do ciclo', async () => {
    const s = await setup();
    await asOwner(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date)
       VALUES ($1, $2, $3, '2027-01-03', '2027-01-10')`,
      [s.ws.id, s.inter.id, s.dec.id],
    );
    await post(s.ana, s.ws.id, {
      description: 'Notebook',
      account_id: s.inter.id,
      category_id: s.eletronicos.id,
      installments_count: 10,
      installment_amount_cents: 28063,
      first_reference_month: '2026-07-01',
    });
    const headers = await login(s.ana);

    const statements = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/cycles/${s.dec.id}/statements`,
      headers,
    });
    const totals = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/cycles/${s.dec.id}/category-totals`,
      headers,
    });

    expect(statements.statusCode).toBe(200);
    expect(
      statements
        .json<{ items: { account_id: string; amount_cents: number }[] }>()
        .items.find((i) => i.account_id === s.inter.id),
    ).toMatchObject({ amount_cents: 28063 });
    expect(totals.statusCode).toBe(200);
    expect(JSON.stringify(totals.json())).toContain(s.eletronicos.id);
  });

  it('empréstimo: a parcela nasce pendente, com vencimento, e entra no checklist', async () => {
    const s = await setup();
    const res = await post(s.ana, s.ws.id, {
      description: 'Nu empréstimo',
      account_id: s.loan.id,
      installments_count: 24,
      installment_amount_cents: 35000,
      first_reference_month: '2026-12-01',
    });
    const { plan } = res.json<Created>();

    const [first] = await installments(plan.id);
    expect(first).toMatchObject({ due_date: '2026-12-15', settled_at: null });

    const checklist = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/cycles/${s.dec.id}/checklist`,
      headers: await login(s.ana),
    });
    expect(
      checklist.json<{ expenses: { item_id: string; is_settled: boolean }[] }>().expenses,
    ).toContainEqual(expect.objectContaining({ item_id: first!.id, is_settled: false }));
  });

  it('com a regra 60/40: cada parcela grava a parte da parceira; status "shared"', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      description: 'Sofá',
      account_id: s.inter.id,
      split_rule_id: s.casal.id,
      installments_count: 5,
      installment_amount_cents: 50000,
      first_reference_month: '2026-12-01',
    });

    expect(res.statusCode).toBe(201);
    const { plan } = res.json<Created>();
    expect(plan.split_rule_id).toBe(s.casal.id);
    expect(plan.status).toMatchObject({
      my_ratio: 0.6,
      my_installment_cents: 30000,
      outstanding_cents: 200000,
      my_outstanding_cents: 120000,
      responsibility: 'shared',
    });
    const rows = await installments(plan.id);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.split_rule_id).toBe(s.casal.id);
      expect(await sharesOf(row.id)).toEqual([{ person_id: s.parceira.id, amount_cents: 20000 }]);
    }
  });

  it('regra "100% Mãe": my_ratio 0, responsabilidade "others"', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      description: 'Plano de saúde da mãe',
      account_id: s.inter.id,
      split_rule_id: s.soMae.id,
      installments_count: 2,
      installment_amount_cents: 10000,
      first_reference_month: '2026-12-01',
    });

    expect(res.json<Created>().plan.status).toMatchObject({
      my_ratio: 0,
      my_installment_cents: 0,
      my_outstanding_cents: 0,
      responsibility: 'others',
    });
  });

  it('ciclo fechado no meio do intervalo não recebe parcela', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      description: 'TV',
      account_id: s.inter.id,
      installments_count: 4,
      installment_amount_cents: 25000,
      first_reference_month: '2026-11-01',
    });

    const { plan, generated_transactions } = res.json<Created>();
    expect(generated_transactions).toBe(2);
    const rows = await installments(plan.id);
    expect(rows.map((r) => r.cycle_id)).toEqual([s.dec.id, s.jan.id]);
    expect(rows.map((r) => r.installment_number)).toEqual([2, 3]);
  });

  it('plano que só começa depois dos ciclos existentes: 0 parcelas, "not_started"', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      description: 'Viagem',
      account_id: s.inter.id,
      installments_count: 6,
      installment_amount_cents: 15000,
      first_reference_month: '2027-03-01',
    });

    expect(res.statusCode).toBe(201);
    const { plan, generated_transactions } = res.json<Created>();
    expect(generated_transactions).toBe(0);
    expect(plan.status).toMatchObject({
      state: 'not_started',
      current_number: null,
      remaining: 6,
      outstanding_cents: 90000,
    });
  });

  it('id do cliente é usado; repetido → 409 DUPLICATE_ID', async () => {
    const s = await setup();
    const id = randomUUID();
    const body = {
      id,
      description: 'Notebook',
      account_id: s.inter.id,
      installments_count: 2,
      installment_amount_cents: 1000,
      first_reference_month: '2026-12-01',
    };

    const first = await post(s.ana, s.ws.id, body);
    const again = await post(s.ana, s.ws.id, body);

    expect(first.json<Created>().plan.id).toBe(id);
    expect(again.statusCode).toBe(409);
    expect(again.json<ErrorBody>().error.code).toBe('DUPLICATE_ID');
  });

  describe('erros de negócio (422)', () => {
    const base = (s: Awaited<ReturnType<typeof setup>>) => ({
      description: 'Notebook',
      account_id: s.inter.id,
      installments_count: 12,
      installment_amount_cents: 28063,
      first_reference_month: '2026-07-01',
    });

    const expectIssue = (res: { statusCode: number; json: <T>() => T }, issue: string) => {
      expect(res.statusCode).toBe(422);
      const { error } = res.json<ErrorBody>();
      expect(error.code).toBe('BUSINESS_RULE');
      expect(error.details?.map((d) => d.issue)).toContain(issue);
    };

    it('amount_required: nem parcela nem total', async () => {
      const s = await setup();
      const body: Record<string, unknown> = base(s);
      delete body.installment_amount_cents;
      expectIssue(await post(s.ana, s.ws.id, body), 'amount_required');
    });

    it('start_required: nem mês inicial nem parcela atual; ou parcela atual sem o mês', async () => {
      const s = await setup();
      const body: Record<string, unknown> = base(s);
      delete body.first_reference_month;
      expectIssue(await post(s.ana, s.ws.id, body), 'start_required');
      expectIssue(
        await post(s.ana, s.ws.id, { ...body, current_installment: 6 }),
        'start_required',
      );
    });

    it('current_out_of_range: parcela atual maior que o total', async () => {
      const s = await setup();
      const body: Record<string, unknown> = base(s);
      delete body.first_reference_month;
      expectIssue(
        await post(s.ana, s.ws.id, {
          ...body,
          current_installment: 13,
          current_reference_month: '2026-12-01',
        }),
        'current_out_of_range',
      );
    });

    it('account_archived', async () => {
      const s = await setup();
      expectIssue(
        await post(s.ana, s.ws.id, { ...base(s), account_id: s.oldAccount.id }),
        'account_archived',
      );
    });

    it('categoria arquivada → archived_reference; de receita → category_scope_mismatch', async () => {
      const s = await setup();
      expectIssue(
        await post(s.ana, s.ws.id, { ...base(s), category_id: s.oldCategory.id }),
        'archived_reference',
      );
      expectIssue(
        await post(s.ana, s.ws.id, { ...base(s), category_id: s.salario.id }),
        'category_scope_mismatch',
      );
    });

    it('conta de outro workspace → 422 INVALID_REFERENCE', async () => {
      const s = await setup();
      const other = await makeRegisteredUser();
      const foreign = await makeAccount({ id: other.workspaceId }, { name: 'Alheia' });

      const res = await post(s.ana, s.ws.id, { ...base(s), account_id: foreign.id });

      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error).toMatchObject({
        code: 'INVALID_REFERENCE',
        details: [{ field: 'account_id', issue: 'not_found' }],
      });
    });

    it('nada é gravado quando falha', async () => {
      const s = await setup();
      await post(s.ana, s.ws.id, { ...base(s), account_id: s.oldAccount.id });
      const { rows } = await asOwner('SELECT 1 FROM installment_plans WHERE workspace_id = $1', [
        s.ws.id,
      ]);
      expect(rows).toHaveLength(0);
    });
  });

  describe('validação (400)', () => {
    it.each([
      ['descrição com X/Y', { description: 'Notebook 6/12' }, 'description'],
      ['descrição vazia', { description: '  ' }, 'description'],
      ['0 parcelas', { installments_count: 0 }, 'installments_count'],
      ['481 parcelas', { installments_count: 481 }, 'installments_count'],
      ['parcela 0', { installment_amount_cents: 0 }, 'installment_amount_cents'],
      ['mês que não é dia 1', { first_reference_month: '2026-12-05' }, 'first_reference_month'],
      ['campo desconhecido', { installment_number: 6 }, undefined],
    ])('%s', async (_name, patch, field) => {
      const s = await setup();
      const res = await post(s.ana, s.ws.id, {
        description: 'Notebook',
        account_id: s.inter.id,
        installments_count: 12,
        installment_amount_cents: 28063,
        first_reference_month: '2026-07-01',
        ...patch,
      });

      expect(res.statusCode).toBe(400);
      const { error } = res.json<ErrorBody>();
      expect(error.code).toBe('VALIDATION_ERROR');
      if (field) expect(error.details?.map((d) => d.field)).toContain(field);
    });
  });

  describe('permissões', () => {
    const body = (s: Awaited<ReturnType<typeof setup>>) => ({
      description: 'Notebook',
      account_id: s.inter.id,
      installments_count: 2,
      installment_amount_cents: 1000,
      first_reference_month: '2026-12-01',
    });

    it('viewer → 403; editor → 201', async () => {
      const s = await setup();
      const viewer = await makeUser();
      const editor = await makeUser();
      await addMember(s.ws, viewer, 'viewer');
      await addMember(s.ws, editor, 'editor');

      expect((await post(viewer, s.ws.id, body(s))).statusCode).toBe(403);
      expect((await post(editor, s.ws.id, body(s))).statusCode).toBe(201);
    });

    it('sem acesso ao workspace → 404', async () => {
      const s = await setup();
      const stranger = await makeUser();

      const res = await post(stranger, s.ws.id, body(s));

      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
    });
  });
});
