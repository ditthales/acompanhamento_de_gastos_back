import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.js';
import { buildTestApp, login } from '../helpers/app.js';
import { asOwner, resetDb } from '../helpers/db.js';
import {
  makeAccount,
  makeCategory,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
} from '../helpers/factories.js';

interface Plan {
  id: string;
  type: string;
  status: { current_number: number | null; outstanding_cents: number };
}
interface Created {
  plan: Plan;
  generated_transactions: number;
}
interface Row {
  id: string;
  cycle_id: string;
  type: string;
  account_id: string | null;
  counterparty_person_id: string | null;
  installment_number: number;
  amount_cents: number;
  due_date: string | null;
  settled_at: Date | null;
}
interface Item {
  item_kind: string;
  due_date: string | null;
  amount_cents: number;
  pending_cents: number;
}
interface List {
  items: Plan[];
  totals: { monthly_cents: number; outstanding_cents: number };
}

describe('parcelamento que uma pessoa me paga (BE-175)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclos do dia 5 ao dia 4: nov-26 fechado, dez-26 aberto e jan-27 planejado. */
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
    const bia = await makePerson(ws, { name: 'Bia' });
    const caio = await makePerson(ws, { name: 'Caio' });
    return { ana, ws, nov, dec, jan, bia, caio };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const call = async (
    s: Setup,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}${path}`,
      headers: await login(s.ana),
      ...(payload ? { payload } : {}),
    });

  /** Emprestei 1.000 à Bia em 10x de 100; em dez/26 ela paga a 4ª, todo dia 10. */
  const loan = (s: Setup) => ({
    type: 'income',
    description: 'Empréstimo',
    counterparty_person_id: s.bia.id,
    due_day: 10,
    installments_count: 10,
    installment_amount_cents: 10000,
    current_installment: 4,
    current_reference_month: '2026-12-01',
  });

  const create = async (s: Setup, body: object = {}) => {
    const res = await call(s, 'POST', '/installment-plans', { ...loan(s), ...body });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<Created>();
  };

  const rows = async (planId: string) =>
    (
      await asOwner<Row>(
        `SELECT id, cycle_id, type::text AS type, account_id, counterparty_person_id,
                installment_number, amount_cents, due_date, settled_at
           FROM transactions WHERE installment_plan_id = $1 AND deleted_at IS NULL
          ORDER BY installment_number`,
        [planId],
      )
    ).rows;

  const receivable = async (s: Setup) =>
    (await call(s, 'GET', `/cycles/${s.dec.id}/checklist`))
      .json<{ incomes: Item[] }>()
      .incomes.filter((i) => i.item_kind === 'receivable');

  const issueOf = (res: { json: <T>() => T }) =>
    res.json<{ error: { details?: { field?: string; issue: string }[] } }>().error.details?.[0];

  it('10x de 100, na 4ª: as parcelas nascem como receita da pessoa e faltam 600', async () => {
    const s = await setup();

    const { plan, generated_transactions } = await create(s);

    expect(generated_transactions).toBe(2);
    expect(plan).toMatchObject({
      type: 'income',
      account_id: null,
      account_name: null,
      counterparty_person_id: s.bia.id,
      counterparty_person_name: 'Bia',
      due_day: 10,
      first_reference_month: '2026-09-01',
      last_reference_month: '2027-06-01',
      status: {
        state: 'active',
        current_number: 4,
        remaining: 6,
        outstanding_cents: 60000,
        my_ratio: 1,
      },
    });
    const common = {
      type: 'income',
      account_id: null,
      counterparty_person_id: s.bia.id,
      amount_cents: 10000,
      settled_at: null,
    };
    expect(await rows(plan.id)).toMatchObject([
      { ...common, cycle_id: s.dec.id, installment_number: 4, due_date: '2026-12-10' },
      { ...common, cycle_id: s.jan.id, installment_number: 5, due_date: '2027-01-10' },
    ]);
  });

  it('a parcela entra na conta da pessoa, com o número, e recebê-la a quita', async () => {
    const s = await setup();
    const { plan } = await create(s);
    const [current] = await rows(plan.id);

    expect(await receivable(s)).toMatchObject([
      { amount_cents: 10000, pending_cents: 10000, due_date: '2026-12-10' },
    ]);
    const balances = (
      await call(s, 'GET', `/people/${s.bia.id}/balances?cycle_id=${s.dec.id}`)
    ).json<{ detail: { incomes: object[] } }>();
    expect(balances.detail.incomes).toMatchObject([
      { transaction_id: current!.id, installment_number: 4, installments_count: 10 },
    ]);

    const settled = await call(s, 'POST', `/transactions/${current!.id}/settle`);
    expect(settled.statusCode, settled.body).toBe(200);
    expect(await receivable(s)).toMatchObject([{ amount_cents: 10000, pending_cents: 0 }]);
  });

  it('não se mistura com o que eu pago: lista, projeção e por credor', async () => {
    const s = await setup();
    const card = await makeAccount(s.ws, { name: 'Inter', kind: 'credit_card' });
    const mine = await makeInstallmentPlan(s.ws, {
      account_id: card.id,
      first_reference_month: '2026-12-01',
      installments_count: 3,
      installment_amount_cents: 5000,
    });
    const paths = [
      '/installment-plans',
      '/installments/projection?from=2026-12-01&months=6',
      '/installments/by-account',
    ];
    const read = () => Promise.all(paths.map(async (p) => (await call(s, 'GET', p)).json<List>()));
    const before = await read();

    const { plan } = await create(s);

    expect(await read()).toEqual(before);
    expect(before[0]!.items.map((p) => p.id)).toEqual([mine.id]);
    const incomes = (await call(s, 'GET', '/installment-plans?type=income')).json<List>();
    expect(incomes.items.map((p) => p.id)).toEqual([plan.id]);
    expect(incomes.totals).toMatchObject({ monthly_cents: 10000, outstanding_cents: 60000 });
  });

  it('sem dia, a parcela não tem vencimento', async () => {
    const s = await setup();
    const { plan } = await create(s, { due_day: null });
    expect((await rows(plan.id)).map((r) => r.due_date)).toEqual([null, null]);
  });

  it('abrir um ciclo novo gera a próxima parcela', async () => {
    const s = await setup();
    const { plan } = await create(s);

    const res = await call(s, 'POST', '/cycles', {
      label: 'fev-mar-27',
      reference_month: '2027-02-01',
      start_date: '2027-02-05',
      end_date: '2027-03-04',
    });

    expect(res.statusCode, res.body).toBe(201);
    expect((await rows(plan.id)).at(-1)).toMatchObject({
      type: 'income',
      installment_number: 6,
      due_date: '2027-02-10',
      counterparty_person_id: s.bia.id,
    });
  });

  it('mudar as datas do ciclo recalcula o vencimento pelo dia do plano', async () => {
    const s = await setup();
    const { plan } = await create(s, { due_day: 5 });
    expect((await rows(plan.id))[1]!.due_date).toBe('2027-01-05');

    const res = await call(s, 'PATCH', `/cycles/${s.jan.id}`, { start_date: '2027-01-06' });

    expect(res.statusCode, res.body).toBe(200);
    expect((await rows(plan.id))[1]!.due_date).toBe('2027-02-04');
  });

  it('vencimento ajustado numa parcela volta ao dia do plano com custom_dates: false', async () => {
    const s = await setup();
    const { plan } = await create(s);
    const [current] = await rows(plan.id);
    const patch = (body: object) => call(s, 'PATCH', `/transactions/${current!.id}`, body);

    expect((await patch({ due_date: '2026-12-20' })).json()).toMatchObject({
      due_date: '2026-12-20',
      custom_dates: true,
    });
    expect((await patch({ custom_dates: false })).json()).toMatchObject({
      due_date: '2026-12-10',
      custom_dates: false,
    });
  });

  describe('edição', () => {
    it('pessoa, dia e valor mudam nas parcelas de ciclos não fechados', async () => {
      const s = await setup();
      const { plan } = await create(s);

      const res = await call(s, 'PATCH', `/installment-plans/${plan.id}`, {
        counterparty_person_id: s.caio.id,
        due_day: 15,
        installment_amount_cents: 12000,
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({
        updated: 2,
        created: 0,
        deleted: 0,
        plan: { counterparty_person_name: 'Caio', due_day: 15 },
      });
      const changed = { type: 'income', counterparty_person_id: s.caio.id, amount_cents: 12000 };
      expect(await rows(plan.id)).toMatchObject([
        { ...changed, due_date: '2026-12-15' },
        { ...changed, due_date: '2027-01-15' },
      ]);
    });

    it('a mesma edição de novo não muda parcela nenhuma', async () => {
      const s = await setup();
      const { plan } = await create(s);
      const res = await call(s, 'PATCH', `/installment-plans/${plan.id}`, { due_day: 10 });
      expect(res.json()).toMatchObject({ updated: 0, created: 0, deleted: 0 });
    });

    it('ciclo fechado não muda', async () => {
      const s = await setup();
      const { plan } = await create(s);
      await asOwner(`UPDATE cycles SET status = 'closed' WHERE id = $1`, [s.dec.id]);

      await call(s, 'PATCH', `/installment-plans/${plan.id}`, { due_day: 20 });

      expect((await rows(plan.id)).map((r) => r.due_date)).toEqual(['2026-12-10', '2027-01-20']);
    });

    it('campos do outro tipo são recusados', async () => {
      const s = await setup();
      const { plan } = await create(s);
      const account = await makeAccount(s.ws, { name: 'Loja' });
      const mine = await makeInstallmentPlan(s.ws, {
        account_id: account.id,
        first_reference_month: '2026-12-01',
      });
      const issue = async (id: string, body: object) => {
        const res = await call(s, 'PATCH', `/installment-plans/${id}`, body);
        expect(res.statusCode, res.body).toBe(422);
        return issueOf(res)?.issue;
      };

      expect(await issue(plan.id, { account_id: account.id })).toBe('account_not_allowed');
      expect(await issue(plan.id, { counterparty_person_id: null })).toBe('person_required');
      expect(await issue(mine.id, { counterparty_person_id: s.bia.id })).toBe('person_not_allowed');
      expect(await issue(mine.id, { due_day: 10 })).toBe('due_day_not_allowed');
      const type = await call(s, 'PATCH', `/installment-plans/${mine.id}`, { type: 'income' });
      expect(type.statusCode).toBe(400);
    });
  });

  it('quitar para de gerar e tira as parcelas dos próximos ciclos', async () => {
    const s = await setup();
    const { plan } = await create(s);

    const res = await call(s, 'POST', `/installment-plans/${plan.id}/cancel`, {});

    expect(res.json()).toMatchObject({ deleted: 1, plan: { status: { state: 'cancelled' } } });
    expect((await rows(plan.id)).map((r) => r.installment_number)).toEqual([4]);
  });

  it('combinações recusadas na criação', async () => {
    const s = await setup();
    const account = await makeAccount(s.ws, { name: 'Loja' });
    const self = (
      await asOwner<{ id: string }>('SELECT id FROM people WHERE workspace_id = $1 AND is_self', [
        s.ws.id,
      ])
    ).rows[0]!;
    const old = await makePerson(s.ws, { name: 'Antiga', archived: true });
    const food = await makeCategory(s.ws, { name: 'Feira', code: 'ZFE', scope: 'expense' });
    const rule = await makeSplitRule(s.ws, {
      method: 'percent',
      participants: [{ person_id: s.bia.id, percent: 100 }],
    });
    const mine = { type: 'expense', counterparty_person_id: null, due_day: null };
    const cases: [object, { field: string; issue: string }][] = [
      [
        { counterparty_person_id: null },
        { field: 'counterparty_person_id', issue: 'person_required' },
      ],
      [
        { counterparty_person_id: self.id },
        { field: 'counterparty_person_id', issue: 'self_person' },
      ],
      [
        { counterparty_person_id: old.id },
        { field: 'counterparty_person_id', issue: 'archived_reference' },
      ],
      [
        { counterparty_person_id: rule.id },
        { field: 'counterparty_person_id', issue: 'not_found' },
      ],
      [{ account_id: account.id }, { field: 'account_id', issue: 'account_not_allowed' }],
      [{ category_id: food.id }, { field: 'category_id', issue: 'category_scope_mismatch' }],
      [{ split_rule_id: rule.id }, { field: 'split_rule_id', issue: 'income_cannot_be_split' }],
      [
        { shares: [{ person_id: s.bia.id, amount_cents: 100 }] },
        { field: 'shares', issue: 'income_cannot_be_split' },
      ],
      [mine, { field: 'account_id', issue: 'account_required' }],
      [
        { ...mine, account_id: account.id, counterparty_person_id: s.bia.id },
        { field: 'counterparty_person_id', issue: 'person_not_allowed' },
      ],
      [
        { ...mine, account_id: account.id, due_day: 10 },
        { field: 'due_day', issue: 'due_day_not_allowed' },
      ],
    ];
    for (const [body, detail] of cases) {
      const res = await call(s, 'POST', '/installment-plans', { ...loan(s), ...body });
      expect(res.statusCode, res.body).toBe(422);
      expect(issueOf(res)).toMatchObject(detail);
    }
    expect((await call(s, 'GET', '/installment-plans?type=income&state=all')).json()).toMatchObject(
      {
        items: [],
      },
    );
  });
});
