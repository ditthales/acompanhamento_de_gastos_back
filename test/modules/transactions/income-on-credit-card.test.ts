import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { dayInCycle } from '../../../src/lib/dates.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import { makeAccount, makeCycle, makeRegisteredUser } from '../../helpers/factories.js';

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string; [k: string]: unknown }[] };
}

const ON_CARD = [{ field: 'account_id', issue: 'income_on_credit_card' }];

/** Só a parte "Up" da migração, para rodar sobre dados gravados antes dela. */
const migrationUp = readFileSync(
  new URL('../../../migrations/026_income_off_credit_card.sql', import.meta.url),
  'utf8',
)
  .split('-- Up Migration')[1]!
  .split('-- Down Migration')[0]!;

describe('Receita não fica em cartão de crédito (BE-159)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclo do salário: 28/12 a 27/01, aberto; o anterior, fechado. Um cartão e uma conta. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const closed = await makeCycle(ws, {
      start_date: '2026-11-28',
      end_date: '2026-12-27',
      status: 'closed',
    });
    const open = await makeCycle(ws, {
      start_date: '2026-12-28',
      end_date: '2027-01-27',
      status: 'open',
    });
    const card = await makeAccount(ws, { name: 'Cartão', kind: 'credit_card', closing_day: 3 });
    const bank = await makeAccount(ws, { name: 'Banco', kind: 'checking' });
    const headers = await login(ana);
    const call = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) =>
      app.inject({
        method,
        url: `/v1/workspaces/${ws.id}/${path}`,
        headers,
        ...(payload ? { payload } : {}),
      });
    return { ws, closed, open, card, bank, call };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const template = {
    type: 'income',
    description: 'Mesada',
    amount_cents: 10000,
    day_of_month: 10,
    starts_on_month: '2026-11-01',
  };

  /** Grava direto no banco, como antes da BE-159. */
  const oldTemplate = async (
    s: Setup,
    opts: { day?: number | null; archived?: boolean; type?: string } = {},
  ) =>
    (
      await asOwner<{ id: string }>(
        `INSERT INTO recurring_templates (workspace_id, type, description, amount_cents, account_id,
                                          day_of_month, starts_on_month, archived_at)
         VALUES ($1, $2::entry_type, 'Mesada', 10000, $3, $4, '2026-11-01',
                 CASE WHEN $5 THEN now() END)
         RETURNING id`,
        [
          s.ws.id,
          opts.type ?? 'income',
          s.card.id,
          opts.day === undefined ? 10 : opts.day,
          opts.archived ?? false,
        ],
      )
    ).rows[0]!.id;

  const oldTx = async (
    s: Setup,
    opts: { templateId?: string; cycleId?: string; due?: string; type?: string; on?: string } = {},
  ) =>
    (
      await asOwnerUnguarded<{ id: string }>(
        `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents,
                                   account_id, recurring_template_id, occurred_on, due_date)
         VALUES ($1, $2, $3::entry_type, 'Mesada', 10000, $4, $5, $6, $7) RETURNING id`,
        [
          s.ws.id,
          opts.cycleId ?? s.open.id,
          opts.type ?? 'income',
          s.card.id,
          opts.templateId ?? null,
          opts.on ?? '2026-12-28',
          opts.due ?? null,
        ],
      )
    ).rows[0]!.id;

  const txRow = async (id: string) =>
    (
      await asOwner<Record<string, unknown>>(
        `SELECT account_id, due_date::text, occurred_on::text, settled_at IS NOT NULL AS settled
           FROM transactions WHERE id = $1`,
        [id],
      )
    ).rows[0]!;

  it('criar recorrente ou lançamento: 422 income_on_credit_card', async () => {
    const s = await setup();

    const recurring = await s.call('POST', 'recurring-templates', {
      ...template,
      account_id: s.card.id,
    });
    const single = await s.call('POST', 'transactions', {
      type: 'income',
      description: 'Bônus',
      amount_cents: 5000,
      occurred_on: '2026-12-30',
      cycle_id: s.open.id,
      account_id: s.card.id,
    });

    for (const res of [recurring, single]) {
      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error.details).toEqual(ON_CARD);
    }
  });

  it('editar recorrente: nem a conta nem o tipo podem levar a receita para o cartão', async () => {
    const s = await setup();
    const create = async (body: object) => {
      const res = await s.call('POST', 'recurring-templates', { ...template, ...body });
      expect(res.statusCode).toBe(201);
      return res.json<{ template: { id: string } }>().template.id;
    };
    const income = await create({ account_id: s.bank.id });
    const expense = await create({ type: 'expense', account_id: s.card.id });

    const toCard = await s.call('PATCH', `recurring-templates/${income}`, {
      account_id: s.card.id,
    });
    const toIncome = await s.call('PATCH', `recurring-templates/${expense}`, { type: 'income' });
    const both = await s.call('PATCH', `recurring-templates/${expense}`, {
      type: 'income',
      account_id: null,
    });

    expect(toCard.json<ErrorBody>().error.details).toEqual(ON_CARD);
    expect(toIncome.json<ErrorBody>().error.details).toEqual(ON_CARD);
    expect(both.statusCode).toBe(200);
  });

  it('editar lançamento: recusa virar receita em cartão; estorno em cartão continua valendo', async () => {
    const s = await setup();
    const refund = await s.call('POST', 'transactions', {
      type: 'expense',
      description: 'Estorno',
      amount_cents: -5000,
      occurred_on: '2026-12-30',
      cycle_id: s.open.id,
      account_id: s.card.id,
    });
    expect(refund.statusCode).toBe(201);

    const res = await s.call('PATCH', `transactions/${refund.json<{ id: string }>().id}`, {
      type: 'income',
      amount_cents: 5000,
    });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual(ON_CARD);
  });

  it('receita antiga em cartão: a nota é editável, e trocar a conta a devolve ao checklist', async () => {
    const s = await setup();
    const id = await oldTx(s, { due: '2027-01-10' });

    expect((await s.call('PATCH', `transactions/${id}`, { notes: 'oi' })).statusCode).toBe(200);
    expect((await s.call('PATCH', `transactions/${id}`, { account_id: null })).statusCode).toBe(
      200,
    );
    const list = await s.call('GET', `cycles/${s.open.id}/checklist`);
    expect(list.json<{ incomes: { item_id: string }[] }>().incomes.map((i) => i.item_id)).toContain(
      id,
    );
  });

  it('conta de recorrente de receita não vira cartão; arquivado não impede', async () => {
    const s = await setup();
    const res = await s.call('POST', 'recurring-templates', {
      ...template,
      account_id: s.bank.id,
      apply_to_open_cycles: false,
    });
    const id = res.json<{ template: { id: string } }>().template.id;
    const toCard = () =>
      s.call('PATCH', `accounts/${s.bank.id}`, { kind: 'credit_card', due_day: 5 });

    const blocked = await toCard();
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json<ErrorBody>().error.details).toEqual([
      { issue: 'account_has_recurring_income', recurring_template_ids: [id] },
    ]);

    await asOwner('UPDATE recurring_templates SET archived_at = now() WHERE id = $1', [id]);
    expect((await toCard()).statusCode).toBe(200);
  });

  describe('migração 026', () => {
    it('receita recorrente sai do cartão, com vencimento, e entra no checklist e no resumo', async () => {
      const s = await setup();
      const templateId = await oldTemplate(s);
      const id = await oldTx(s, { templateId });
      const summary = async () =>
        (await s.call('GET', `cycles/${s.open.id}/summary`)).json<{
          pending_income_cents: number;
        }>().pending_income_cents;
      expect(await summary()).toBe(0);

      await asOwner(migrationUp);

      expect(await txRow(id)).toEqual({
        account_id: null,
        due_date: '2027-01-10',
        occurred_on: '2027-01-10',
        settled: false,
      });
      expect(await summary()).toBe(10000);
      const { rows } = await asOwner('SELECT account_id FROM recurring_templates WHERE id = $1', [
        templateId,
      ]);
      expect(rows).toEqual([{ account_id: null }]);
    });

    it('o vencimento é o mesmo de dayInCycle, também em mês curto e sem dia', async () => {
      const s = await setup();
      const feb = await makeCycle(s.ws, { start_date: '2027-01-28', end_date: '2027-02-27' });
      const cases = [];
      for (const cycle of [
        { ...s.open, start_date: '2026-12-28', end_date: '2027-01-27' },
        { ...feb, start_date: '2027-01-28', end_date: '2027-02-27' },
      ]) {
        for (const day of [1, 10, 27, 28, 29, 30, 31, null]) {
          const templateId = await oldTemplate(s, { day });
          const id = await oldTx(s, { templateId, cycleId: cycle.id, on: cycle.start_date });
          cases.push({ id, due: day === null ? null : dayInCycle(cycle, day), cycle });
        }
      }

      await asOwner(migrationUp);

      for (const c of cases) {
        expect(await txRow(c.id)).toMatchObject({
          account_id: null,
          due_date: c.due,
          occurred_on: c.due ?? c.cycle.start_date,
        });
      }
    });

    it('avulsa: com vencimento fica pendente; sem ele, recebida', async () => {
      const s = await setup();
      const pending = await oldTx(s, { due: '2027-01-15' });
      const received = await oldTx(s);

      await asOwner(migrationUp);

      expect(await txRow(pending)).toMatchObject({
        account_id: null,
        due_date: '2027-01-15',
        settled: false,
      });
      expect(await txRow(received)).toMatchObject({ account_id: null, settled: true });
    });

    it('não mexe em ciclo fechado, recorrente arquivado, despesa nem outras contas', async () => {
      const s = await setup();
      const active = await oldTemplate(s);
      const archived = await oldTemplate(s, { archived: true });
      const ids = [
        await oldTx(s, { templateId: active, cycleId: s.closed.id, on: '2026-11-28' }),
        await oldTx(s, { templateId: archived }),
        await oldTx(s, { type: 'expense' }),
      ];
      const before = await Promise.all(ids.map(txRow));

      await asOwner(migrationUp);

      expect(await Promise.all(ids.map(txRow))).toEqual(before);
    });
  });
});
