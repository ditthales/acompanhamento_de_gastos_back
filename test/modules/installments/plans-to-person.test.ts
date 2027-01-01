import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  makeAccount,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRegisteredUser,
} from '../../helpers/factories.js';

interface Created {
  plan: { id: string };
}
interface Item {
  item_kind: string;
}

describe('parcelamento que eu pago a uma pessoa (BE-177)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclos do dia 5 ao dia 4: dez-26 aberto e jan-27 planejado. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    const bia = await makePerson(ws, { name: 'Bia' });
    const checking = await makeAccount(ws, { name: 'Corrente', kind: 'checking' });
    const card = await makeAccount(ws, { name: 'Inter', kind: 'credit_card' });
    return { ana, ws, dec, jan, mae, bia, checking, card };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const call = async (s: Setup, method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) =>
    app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}${path}`,
      headers: await login(s.ana),
      ...(payload ? { payload } : {}),
    });

  /** A mãe pagou o iPhone à vista; devolvo 24x de 300, todo dia 10, a partir de dez/26. */
  const iphone = (s: Setup) => ({
    description: 'iPhone',
    counterparty_person_id: s.mae.id,
    due_day: 10,
    installments_count: 24,
    installment_amount_cents: 30000,
    first_reference_month: '2026-12-01',
  });

  const create = async (s: Setup, body: object = {}) => {
    const res = await call(s, 'POST', '/installment-plans', { ...iphone(s), ...body });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<Created>().plan;
  };

  const patch = async (s: Setup, id: string, body: object) => {
    const res = await call(s, 'PATCH', `/installment-plans/${id}`, body);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ plan: object; updated: number }>();
  };

  const rows = async (planId: string) =>
    (
      await asOwner<{ id: string; due_date: string | null }>(
        `SELECT id, cycle_id, type::text AS type, account_id, counterparty_person_id,
                installment_number, amount_cents, due_date, settled_at
           FROM transactions WHERE installment_plan_id = $1 AND deleted_at IS NULL
          ORDER BY installment_number`,
        [planId],
      )
    ).rows;

  const expenses = async (s: Setup) =>
    (await call(s, 'GET', `/cycles/${s.dec.id}/checklist`)).json<{ expenses: Item[] }>().expenses;

  const refused = async (s: Setup, method: 'POST' | 'PATCH', path: string, body: object) => {
    const res = await call(s, method, path, body);
    expect(res.statusCode, res.body).toBe(422);
    return res.json<{ error: { details: { field: string; issue: string }[] } }>().error.details[0];
  };

  it('24x de 300 sem conta: cada parcela é uma despesa pendente com a pessoa', async () => {
    const s = await setup();

    const plan = await create(s);

    expect(plan).toMatchObject({
      type: 'expense',
      account_id: null,
      account_name: null,
      counterparty_person_id: s.mae.id,
      counterparty_person_name: 'Mãe',
      due_day: 10,
      status: { current_number: 1, remaining: 23, outstanding_cents: 690000 },
    });
    const common = {
      type: 'expense',
      account_id: null,
      counterparty_person_id: s.mae.id,
      amount_cents: 30000,
      settled_at: null,
    };
    expect(await rows(plan.id)).toMatchObject([
      { ...common, cycle_id: s.dec.id, installment_number: 1, due_date: '2026-12-10' },
      { ...common, cycle_id: s.jan.id, installment_number: 2, due_date: '2027-01-10' },
    ]);
  });

  it('a parcela entra no que eu pago à pessoa, com o número, e pagá-la a quita', async () => {
    const s = await setup();
    const plan = await create(s);
    const [current] = await rows(plan.id);

    expect(await expenses(s)).toMatchObject([
      {
        item_kind: 'payable',
        amount_cents: 30000,
        pending_cents: 30000,
        due_date: '2026-12-10',
      },
    ]);
    const balances = (
      await call(s, 'GET', `/people/${s.mae.id}/balances?cycle_id=${s.dec.id}`)
    ).json<{ detail: { expenses: object[] } }>();
    expect(balances.detail.expenses).toMatchObject([
      { transaction_id: current!.id, installment_number: 1, installments_count: 24 },
    ]);

    const settled = await call(s, 'POST', `/transactions/${current!.id}/settle`);
    expect(settled.statusCode, settled.body).toBe(200);
    expect(await expenses(s)).toMatchObject([
      { item_kind: 'payable', amount_cents: 30000, pending_cents: 0 },
    ]);
  });

  it('com a conta de onde sai o dinheiro, a parcela tem as duas', async () => {
    const s = await setup();
    const plan = await create(s, { account_id: s.checking.id });
    expect(await rows(plan.id)).toMatchObject([
      { account_id: s.checking.id, counterparty_person_id: s.mae.id, due_date: '2026-12-10' },
      { account_id: s.checking.id, counterparty_person_id: s.mae.id, due_date: '2027-01-10' },
    ]);
    expect(await expenses(s)).toMatchObject([{ item_kind: 'payable', pending_cents: 30000 }]);
  });

  it('sem o dia combinado, vale o da conta; sem conta, não há vencimento', async () => {
    const s = await setup();
    const loan = await makeAccount(s.ws, { name: 'Boleto', kind: 'loan', due_day: 20 });
    const byAccount = await create(s, { account_id: loan.id, due_day: null });
    const none = await create(s, { due_day: null });
    expect((await rows(byAccount.id)).map((r) => r.due_date)).toEqual(['2026-12-20', '2027-01-20']);
    expect((await rows(none.id)).map((r) => r.due_date)).toEqual([null, null]);
  });

  it('dividido com outra pessoa: ela me deve a parte dela e eu pago tudo à mãe', async () => {
    const s = await setup();
    await create(s, { shares: [{ person_id: s.bia.id, amount_cents: 10000 }] });
    const list = (await call(s, 'GET', `/cycles/${s.dec.id}/checklist`)).json<{
      incomes: Item[];
      expenses: Item[];
    }>();
    expect(list.expenses).toMatchObject([{ item_kind: 'payable', pending_cents: 30000 }]);
    expect(list.incomes).toMatchObject([{ item_kind: 'receivable', pending_cents: 10000 }]);
  });

  it('conta no que eu devo, e em "por credor" o credor é a pessoa', async () => {
    const s = await setup();
    await makeInstallmentPlan(s.ws, {
      account_id: s.checking.id,
      first_reference_month: '2026-12-01',
      installments_count: 3,
      installment_amount_cents: 5000,
    });
    await create(s);
    await create(s, { account_id: s.checking.id, installments_count: 2 });

    const list = (await call(s, 'GET', '/installment-plans')).json<{
      totals: { outstanding_cents: number };
    }>();
    const creditors = (await call(s, 'GET', '/installments/by-account')).json<{
      items: { outstanding_cents: number }[];
    }>();
    const projection = (
      await call(s, 'GET', '/installments/projection?from=2026-12-01&months=1')
    ).json<{ items: object[] }>();

    expect(creditors.items).toEqual([
      {
        account_id: null,
        account_name: null,
        kind: null,
        person_id: s.mae.id,
        person_name: 'Mãe',
        plans_count: 2,
        outstanding_cents: 720000,
        monthly_cents: 60000,
        my_outstanding_cents: 720000,
      },
      {
        account_id: s.checking.id,
        account_name: 'Corrente',
        kind: 'checking',
        person_id: null,
        person_name: null,
        plans_count: 1,
        outstanding_cents: 10000,
        monthly_cents: 5000,
        my_outstanding_cents: 10000,
      },
    ]);
    expect(list.totals.outstanding_cents).toBe(730000);
    expect(projection.items).toMatchObject([{ total_cents: 65000 }]);
  });

  it('mudar as datas do ciclo recalcula o vencimento pelo dia combinado', async () => {
    const s = await setup();
    const plan = await create(s, { due_day: 5 });
    const res = await call(s, 'PATCH', `/cycles/${s.jan.id}`, { start_date: '2027-01-06' });
    expect(res.statusCode, res.body).toBe(200);
    expect((await rows(plan.id))[1]!.due_date).toBe('2027-02-04');
  });

  describe('edição', () => {
    it('trocar a pessoa e o dia muda as parcelas, menos as de ciclo fechado', async () => {
      const s = await setup();
      const plan = await create(s);
      await asOwner(`UPDATE cycles SET status = 'closed' WHERE id = $1`, [s.dec.id]);

      const { updated } = await patch(s, plan.id, {
        counterparty_person_id: s.bia.id,
        due_day: 15,
      });

      expect(updated).toBe(1);
      expect(await rows(plan.id)).toMatchObject([
        { counterparty_person_id: s.mae.id, due_date: '2026-12-10' },
        { counterparty_person_id: s.bia.id, due_date: '2027-01-15' },
      ]);
    });

    it('tirar a pessoa tira o dia, e pôr de volta permite tirar a conta', async () => {
      const s = await setup();
      const plan = await create(s, { account_id: s.checking.id });

      expect((await patch(s, plan.id, { counterparty_person_id: null })).plan).toMatchObject({
        account_id: s.checking.id,
        counterparty_person_id: null,
        due_day: null,
      });
      expect(await rows(plan.id)).toMatchObject([
        { counterparty_person_id: null, due_date: null },
        { counterparty_person_id: null, due_date: null },
      ]);

      const back = { counterparty_person_id: s.mae.id, account_id: null };
      expect((await patch(s, plan.id, back)).plan).toMatchObject(back);
      expect(await rows(plan.id)).toMatchObject([back, back]);
    });

    it('o estado final precisa ser válido', async () => {
      const s = await setup();
      const plan = await create(s);
      const path = `/installment-plans/${plan.id}`;
      expect(await refused(s, 'PATCH', path, { counterparty_person_id: null })).toMatchObject({
        field: 'account_id',
        issue: 'account_required',
      });
      expect(await refused(s, 'PATCH', path, { account_id: s.card.id })).toMatchObject({
        field: 'counterparty_person_id',
        issue: 'person_on_credit_card',
      });
      // Passar para o cartão tirando a pessoa junto pode.
      await patch(s, plan.id, { account_id: s.card.id, counterparty_person_id: null });
    });
  });

  it('combinações recusadas na criação', async () => {
    const s = await setup();
    const self = (
      await asOwner<{ id: string }>('SELECT id FROM people WHERE workspace_id = $1 AND is_self', [
        s.ws.id,
      ])
    ).rows[0]!;
    const old = await makePerson(s.ws, { name: 'Antiga', archived: true });
    const cases: [object, { field: string; issue: string }][] = [
      [
        { counterparty_person_id: self.id },
        { field: 'counterparty_person_id', issue: 'self_person' },
      ],
      [
        { counterparty_person_id: old.id },
        { field: 'counterparty_person_id', issue: 'archived_reference' },
      ],
      [
        { account_id: s.card.id },
        { field: 'counterparty_person_id', issue: 'person_on_credit_card' },
      ],
      [
        { counterparty_person_id: null, due_day: null },
        { field: 'account_id', issue: 'account_required' },
      ],
      [
        { counterparty_person_id: null, account_id: s.checking.id },
        { field: 'due_day', issue: 'due_day_not_allowed' },
      ],
    ];
    for (const [body, detail] of cases) {
      const got = await refused(s, 'POST', '/installment-plans', { ...iphone(s), ...body });
      expect(got).toMatchObject(detail);
    }
  });
});
