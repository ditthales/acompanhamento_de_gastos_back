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
  makeUser,
} from '../../helpers/factories.js';

interface Item {
  item_kind: string;
  item_id: string;
  label: string;
  type: string;
  due_date: string | null;
  amount_cents: number;
  pending_cents: number;
  is_settled: boolean;
  [extra: string]: unknown;
}

interface Checklist {
  expenses: Item[];
  incomes: Item[];
}

describe('GET {ws}/cycles/{id}/checklist (BE-059)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const get = async (user: { id: string }, workspaceId: string, id: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/cycles/${id}/checklist${query}`,
      headers: await login(user),
    });

  const insertTx = async (
    ws: { id: string },
    cycleId: string,
    t: {
      type?: 'expense' | 'income';
      account_id: string;
      category_id?: string | null;
      description: string;
      amount_cents: number;
      due_date?: string | null;
      settled?: boolean;
    },
  ) =>
    (
      await asOwner<{ id: string }>(
        `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, category_id,
                                   description, amount_cents, occurred_on, due_date, settled_at)
         VALUES ($1, $2, $3::entry_type, $4, $5, $6, $7, '2026-12-10', $8,
                 CASE WHEN $9 THEN now() END)
         RETURNING id`,
        [
          ws.id,
          cycleId,
          t.type ?? 'expense',
          t.account_id,
          t.category_id ?? null,
          t.description,
          t.amount_cents,
          t.due_date ?? null,
          t.settled ?? false,
        ],
      )
    ).rows[0]!.id;

  /**
   * Ciclo dez-26: fatura Inter (não paga) com 3 compras (1.500,00 + 2.000,00 + 623,50 = 4.123,50),
   * condomínio de 650,00 pago no Itaú, salário de 9.000,00 recebido, e a Parceira com 2 partes
   * (300,00 + 382,10) e 1 acerto de 200,00.
   */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const itau = await makeAccount(ws, { name: 'Itaú', kind: 'checking' });
    const moradia = await makeCategory(ws, { name: 'Moradia' });
    const salario = await makeCategory(ws, { name: 'Salário', scope: 'income' });
    const { rows } = await asOwner<{ id: string }>(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date)
       VALUES ($1, $2, $3, '2027-01-03', '2027-01-10') RETURNING id`,
      [ws.id, inter.id, dec.id],
    );
    const statementId = rows[0]!.id;
    const c1 = await insertTx(ws, dec.id, {
      account_id: inter.id,
      description: 'Mercado',
      amount_cents: 150000,
    });
    const c2 = await insertTx(ws, dec.id, {
      account_id: inter.id,
      description: 'Farmácia',
      amount_cents: 200000,
    });
    await insertTx(ws, dec.id, { account_id: inter.id, description: 'Posto', amount_cents: 62350 });
    const condo = await insertTx(ws, dec.id, {
      account_id: itau.id,
      category_id: moradia.id,
      description: 'Condomínio',
      amount_cents: 65000,
      due_date: '2026-12-10',
      settled: true,
    });
    const salary = await insertTx(ws, dec.id, {
      type: 'income',
      account_id: itau.id,
      category_id: salario.id,
      description: 'Salário',
      amount_cents: 900000,
      due_date: '2026-12-05',
      settled: true,
    });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    await asOwner(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $4, 30000), ($1, $3, $4, 38210)`,
      [ws.id, c1, c2, parceira.id],
    );
    await asOwner(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
       VALUES ($1, $2, $3, 20000, '2026-12-15')`,
      [ws.id, parceira.id, dec.id],
    );
    return { ana, ws, dec, inter, itau, moradia, salario, statementId, condo, salary, parceira };
  };

  it('monta despesas e receitas com os campos de cada item_kind', async () => {
    const s = await setup();

    const res = await get(s.ana, s.ana.workspaceId, s.dec.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Checklist>()).toEqual({
      expenses: [
        {
          item_kind: 'statement',
          item_id: s.statementId,
          label: 'Inter',
          type: 'expense',
          due_date: '2027-01-10',
          amount_cents: 412350,
          pending_cents: 412350,
          is_settled: false,
          account_id: s.inter.id,
          custom_dates: false,
          settled_amount_cents: null,
          status: 'open',
          carried_in_cents: 0,
          carried_out_cents: 0,
          closed_on: null,
          projected_cents: 412350,
        },
        {
          item_kind: 'transaction',
          item_id: s.condo,
          label: 'Condomínio',
          type: 'expense',
          due_date: '2026-12-10',
          amount_cents: 65000,
          pending_cents: 0,
          is_settled: true,
          account_id: s.itau.id,
          category_id: s.moradia.id,
          custom_dates: false,
          recurring_template_id: null,
          custom_amount: false,
          installment_plan_id: null,
        },
      ],
      incomes: [
        {
          item_kind: 'receivable',
          item_id: s.parceira.id,
          label: 'Parceira',
          type: 'income',
          due_date: null,
          amount_cents: 68210,
          pending_cents: 48210,
          is_settled: false,
          owed_cents: 68210,
          settled_cents: 20000,
          received_cents: 20000,
          agreed_cents: null,
          carried_in_cents: 0,
          forecast_in_cents: 0,
          deferred_cents: 0,
        },
        {
          item_kind: 'transaction',
          item_id: s.salary,
          label: 'Salário',
          type: 'income',
          due_date: '2026-12-05',
          amount_cents: 900000,
          pending_cents: 0,
          is_settled: true,
          account_id: s.itau.id,
          category_id: s.salario.id,
          custom_dates: false,
          recurring_template_id: null,
          custom_amount: false,
          installment_plan_id: null,
        },
      ],
    });
  });

  it('estorno na fatura reduz o valor dela', async () => {
    const s = await setup();
    await insertTx(s.ws, s.dec.id, {
      account_id: s.inter.id,
      description: 'Estorno Farmácia',
      amount_cents: -35000,
    });

    const body = (await get(s.ana, s.ana.workspaceId, s.dec.id)).json<Checklist>();

    expect(body.expenses.find((i) => i.item_kind === 'statement')!.amount_cents).toBe(377350);
  });

  it('despesa no débito já paga aparece com is_settled: true; fatura paga traz o valor pago', async () => {
    const s = await setup();
    const id = await insertTx(s.ws, s.dec.id, {
      account_id: s.itau.id,
      description: 'Padaria',
      amount_cents: 2500,
      settled: true,
    });
    await asOwner(
      `UPDATE account_statements SET settled_at = now(), settled_amount_cents = 412350
        WHERE id = $1`,
      [s.statementId],
    );

    const body = (await get(s.ana, s.ana.workspaceId, s.dec.id)).json<Checklist>();

    expect(body.expenses.find((i) => i.item_id === id)).toMatchObject({
      item_kind: 'transaction',
      is_settled: true,
      category_id: null,
    });
    expect(body.expenses.find((i) => i.item_id === s.statementId)).toMatchObject({
      is_settled: true,
      settled_amount_cents: 412350,
      status: 'paid',
    });
  });

  it('pending_only=true tira os pagos; type=income traz só receitas', async () => {
    const s = await setup();

    const pending = (
      await get(s.ana, s.ana.workspaceId, s.dec.id, '?pending_only=true')
    ).json<Checklist>();
    expect(pending.expenses.map((i) => i.label)).toEqual(['Inter']);
    expect(pending.incomes.map((i) => i.label)).toEqual(['Parceira']);

    const incomes = (
      await get(s.ana, s.ana.workspaceId, s.dec.id, '?type=income')
    ).json<Checklist>();
    expect(incomes.expenses).toEqual([]);
    expect(incomes.incomes.map((i) => i.label)).toEqual(['Parceira', 'Salário']);

    const both = (
      await get(s.ana, s.ana.workspaceId, s.dec.id, '?type=expense&pending_only=true')
    ).json<Checklist>();
    expect(both).toEqual({ expenses: [pending.expenses[0]], incomes: [] });
  });

  it('pendente de receitas − pendente de despesas = projected_balance_cents do resumo', async () => {
    const s = await setup();
    await insertTx(s.ws, s.dec.id, {
      account_id: s.itau.id,
      description: 'Luz',
      amount_cents: 18000,
      due_date: '2026-12-20',
    });

    const body = (await get(s.ana, s.ana.workspaceId, s.dec.id)).json<Checklist>();
    const pending = (items: Item[]) =>
      items.filter((i) => !i.is_settled).reduce((sum, i) => sum + i.pending_cents, 0);
    const summary = (
      await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${s.ana.workspaceId}/cycles/${s.dec.id}/summary`,
        headers: await login(s.ana),
      })
    ).json<{ projected_balance_cents: number }>();

    expect(pending(body.incomes) - pending(body.expenses)).toBe(summary.projected_balance_cents);
    expect(summary.projected_balance_cents).toBe(48210 - 412350 - 18000);
  });

  describe('pessoas e pending_cents (BE-110)', () => {
    const settle = async (user: { id: string }, workspaceId: string, body: object) =>
      app.inject({
        method: 'POST',
        url: `/v1/workspaces/${workspaceId}/settlements`,
        headers: await login(user),
        payload: body,
      });

    it('acerto maior que o devido: o que sobra vira payable, e o recebido continua nas receitas', async () => {
      const s = await setup();
      // Saldo 482,10; acerto de 512,10 deixa −30,00.
      const res = await settle(s.ana, s.ws.id, {
        person_id: s.parceira.id,
        cycle_id: s.dec.id,
        amount_cents: 51210,
      });
      expect(res.statusCode).toBe(201);

      const body = (await get(s.ana, s.ws.id, s.dec.id)).json<Checklist>();

      expect(body.expenses.find((i) => i.item_id === s.parceira.id)).toEqual({
        item_kind: 'payable',
        item_id: s.parceira.id,
        label: 'Parceira',
        type: 'expense',
        due_date: null,
        amount_cents: 3000,
        pending_cents: 3000,
        is_settled: false,
        owed_cents: 68210,
        settled_cents: 71210,
        received_cents: 71210,
        agreed_cents: null,
        carried_in_cents: 0,
        forecast_in_cents: 0,
        deferred_cents: 0,
      });
      expect(body.incomes.find((i) => i.item_id === s.parceira.id)).toMatchObject({
        item_kind: 'receivable',
        amount_cents: 71210,
        pending_cents: 0,
        is_settled: true,
      });

      const pending = (
        await get(s.ana, s.ws.id, s.dec.id, '?type=expense&pending_only=true')
      ).json<Checklist>();
      expect(pending.expenses.map((i) => i.label)).toEqual(['Inter', 'Parceira']);
    });

    it('saldo positivo e saldo zero continuam receivable; zero vem quitado', async () => {
      const s = await setup();
      const person = async () =>
        (await get(s.ana, s.ws.id, s.dec.id))
          .json<Checklist>()
          .incomes.find((i) => i.item_id === s.parceira.id);
      expect(await person()).toMatchObject({
        item_kind: 'receivable',
        type: 'income',
        amount_cents: 68210,
        pending_cents: 48210,
        is_settled: false,
      });

      await settle(s.ana, s.ws.id, {
        person_id: s.parceira.id,
        cycle_id: s.dec.id,
        settle_balance: true,
      });

      expect(await person()).toMatchObject({
        item_kind: 'receivable',
        type: 'income',
        amount_cents: 68210,
        pending_cents: 0,
        is_settled: true,
      });
    });

    it('pending_cents de fatura e de lançamento: o valor se não pago, 0 se pago', async () => {
      const s = await setup();
      const light = await insertTx(s.ws, s.dec.id, {
        account_id: s.itau.id,
        description: 'Luz',
        amount_cents: 18000,
      });
      const item = async (id: string) =>
        (await get(s.ana, s.ws.id, s.dec.id))
          .json<Checklist>()
          .expenses.find((i) => i.item_id === id);

      expect(await item(s.statementId)).toMatchObject({
        amount_cents: 412350,
        pending_cents: 412350,
      });
      expect(await item(light)).toMatchObject({ amount_cents: 18000, pending_cents: 18000 });
      expect(await item(s.condo)).toMatchObject({ amount_cents: 65000, pending_cents: 0 });

      await asOwner(`UPDATE account_statements SET settled_at = now() WHERE id = $1`, [
        s.statementId,
      ]);
      await asOwner(`UPDATE transactions SET settled_at = now() WHERE id = $1`, [light]);

      expect(await item(s.statementId)).toMatchObject({ amount_cents: 412350, pending_cents: 0 });
      expect(await item(light)).toMatchObject({ amount_cents: 18000, pending_cents: 0 });
    });
  });

  it('ciclo vazio: listas vazias; viewer pode ler', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const viewer = await makeUser();
    await addMember(ws, viewer, 'viewer');

    const res = await get(viewer, ana.workspaceId, jan.id);

    expect(res.statusCode).toBe(200);
    expect(res.json<Checklist>()).toEqual({ expenses: [], incomes: [] });
  });

  it('query inválida: 400; outro workspace ou inexistente: 404', async () => {
    const { ana, dec } = await setup();
    const bia = await makeRegisteredUser();
    const other = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04' },
    );

    for (const q of ['?type=outro', '?pending_only=sim', '?foo=1']) {
      expect((await get(ana, ana.workspaceId, dec.id, q)).statusCode, q).toBe(400);
    }
    expect((await get(ana, ana.workspaceId, other.id)).statusCode).toBe(404);
    expect((await get(ana, ana.workspaceId, randomUUID())).statusCode).toBe(404);
  });
});
