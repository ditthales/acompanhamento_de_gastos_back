import { beforeEach, describe, expect, it } from 'vitest';
// Mesmos parsers de tipo da API (date como string, int8 como number) nas conexões do teste.
import '../../../src/db/pool.js';
import { applyRecurring, type ApplyRecurringArgs } from '../../../src/modules/recurring/apply.js';
import { asAppUser, asOwner, resetDb } from '../../helpers/db.js';
import {
  makeAccount,
  makeCategory,
  makeCycle,
  makePerson,
  makeRecurringTemplate,
  makeRegisteredUser,
  makeSplitRule,
} from '../../helpers/factories.js';

interface RecurringTx {
  id: string;
  cycle_id: string;
  type: string;
  description: string;
  amount_cents: number;
  account_id: string | null;
  category_id: string | null;
  counterparty_person_id: string | null;
  split_rule_id: string | null;
  occurred_on: string;
  due_date: string | null;
  settled_at: Date | null;
  created_by: string | null;
  deleted_at: Date | null;
}

describe('applyRecurring (BE-094)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  /** Ana com o ciclo dez-26-jan-27 (05/12 a 04/01, aberto). */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    return { ana, ws, dec };
  };

  /** Roda como o usuário (RLS) e grava (COMMIT). */
  const apply = (user: { id: string }, args: ApplyRecurringArgs) =>
    asAppUser(user.id, async (tx) => {
      const created = await applyRecurring(tx, args);
      await tx.query('COMMIT');
      return created;
    });

  const generated = async (templateId: string, opts: { withDeleted?: boolean } = {}) =>
    (
      await asOwner<RecurringTx>(
        `SELECT id, cycle_id, type::text, description, amount_cents, account_id, category_id,
                counterparty_person_id, split_rule_id, occurred_on::text, due_date::text,
                settled_at, created_by, deleted_at
           FROM transactions
          WHERE recurring_template_id = $1 AND ($2 OR deleted_at IS NULL)
          ORDER BY occurred_on`,
        [templateId, opts.withDeleted ?? false],
      )
    ).rows;

  it('cria o lançamento com os campos do modelo, pendente e com vencimento no ciclo', async () => {
    const { ana, ws, dec } = await setup();
    const checking = await makeAccount(ws, { name: 'Itaú', kind: 'checking' });
    const cat = await makeCategory(ws, { name: 'Moradia' });
    const tpl = await makeRecurringTemplate(ws, {
      starts_on_month: '2026-01-01',
      account_id: checking.id,
      category_id: cat.id,
      day_of_month: 10,
    });

    expect(await apply(ana, { wsId: ws.id, cycleId: dec.id })).toBe(1);

    expect(await generated(tpl.id)).toEqual([
      expect.objectContaining({
        cycle_id: dec.id,
        type: 'expense',
        description: 'Condomínio',
        amount_cents: 65000,
        account_id: checking.id,
        category_id: cat.id,
        counterparty_person_id: null,
        split_rule_id: null,
        due_date: '2026-12-10',
        occurred_on: '2026-12-10',
        settled_at: null,
        created_by: ana.id,
      }),
    ]);
  });

  it('receita com pessoa de contraparte (mesada do pai), sem dia: occurred_on = início do ciclo', async () => {
    const { ana, ws, dec } = await setup();
    const pai = await makePerson(ws, { name: 'Pai' });
    const tpl = await makeRecurringTemplate(ws, {
      starts_on_month: '2026-12-01',
      type: 'income',
      description: 'Mesada pai',
      amount_cents: 50000,
      counterparty_person_id: pai.id,
    });

    await apply(ana, { wsId: ws.id, cycleId: dec.id });

    expect(await generated(tpl.id)).toEqual([
      expect.objectContaining({
        type: 'income',
        counterparty_person_id: pai.id,
        due_date: null,
        occurred_on: '2026-12-05',
      }),
    ]);
  });

  it('modelo fora do intervalo (começa depois ou terminou antes) não gera', async () => {
    const { ana, ws, dec } = await setup();
    const later = await makeRecurringTemplate(ws, { starts_on_month: '2027-01-01' });
    const ended = await makeRecurringTemplate(ws, {
      starts_on_month: '2026-01-01',
      ends_on_month: '2026-11-01',
    });
    const lastMonth = await makeRecurringTemplate(ws, {
      starts_on_month: '2026-01-01',
      ends_on_month: '2026-12-01',
    });

    expect(await apply(ana, { wsId: ws.id, cycleId: dec.id })).toBe(1);

    expect(await generated(later.id)).toEqual([]);
    expect(await generated(ended.id)).toEqual([]);
    expect(await generated(lastMonth.id)).toHaveLength(1);
  });

  it('rodar duas vezes gera um só', async () => {
    const { ana, ws, dec } = await setup();
    const tpl = await makeRecurringTemplate(ws, { starts_on_month: '2026-01-01' });

    expect(await apply(ana, { wsId: ws.id, cycleId: dec.id })).toBe(1);
    expect(await apply(ana, { wsId: ws.id, cycleId: dec.id })).toBe(0);

    expect(await generated(tpl.id)).toHaveLength(1);
  });

  it('item excluído pelo usuário não volta', async () => {
    const { ana, ws, dec } = await setup();
    const tpl = await makeRecurringTemplate(ws, { starts_on_month: '2026-01-01' });
    await apply(ana, { wsId: ws.id, cycleId: dec.id });
    await asOwner(`UPDATE transactions SET deleted_at = now() WHERE recurring_template_id = $1`, [
      tpl.id,
    ]);

    expect(await apply(ana, { wsId: ws.id, cycleId: dec.id })).toBe(0);

    expect(await generated(tpl.id)).toEqual([]);
    expect(await generated(tpl.id, { withDeleted: true })).toHaveLength(1);
  });

  it('assinatura no cartão: sem due_date, occurred_on = início do ciclo, entra na fatura', async () => {
    const { ana, ws, dec } = await setup();
    const card = await makeAccount(ws, {
      name: 'Inter',
      kind: 'credit_card',
      closing_day: 3,
      due_day: 10,
    });
    await asOwner(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date)
       VALUES ($1, $2, $3, '2027-01-03', '2027-01-10')`,
      [ws.id, card.id, dec.id],
    );
    const tpl = await makeRecurringTemplate(ws, {
      starts_on_month: '2026-01-01',
      description: 'Streaming',
      amount_cents: 3990,
      account_id: card.id,
      day_of_month: 15,
    });

    await apply(ana, { wsId: ws.id, cycleId: dec.id });

    expect(await generated(tpl.id)).toEqual([
      expect.objectContaining({ due_date: null, occurred_on: '2026-12-05', settled_at: null }),
    ]);
    const statement = await asOwner<{ amount_cents: number }>(
      `SELECT amount_cents::int AS amount_cents FROM cycle_checklist
        WHERE cycle_id = $1 AND item_kind = 'statement'`,
      [dec.id],
    );
    expect(statement.rows).toEqual([{ amount_cents: 3990 }]);
  });

  it('dia 31 num ciclo de 05/04 a 04/05 usa 30/04', async () => {
    const { ana, ws } = await setup();
    const apr = await makeCycle(ws, { start_date: '2027-04-05', end_date: '2027-05-04' });
    const tpl = await makeRecurringTemplate(ws, {
      starts_on_month: '2026-01-01',
      day_of_month: 31,
    });

    await apply(ana, { wsId: ws.id, cycleId: apr.id });

    expect((await generated(tpl.id)).map((t) => t.due_date)).toEqual(['2027-04-30']);
  });

  it('modelo com regra 60/40 grava a parte da parceira', async () => {
    const { ana, ws, dec } = await setup();
    const { rows } = await asOwner<{ id: string }>(
      `SELECT id FROM people WHERE workspace_id = $1 AND is_self`,
      [ws.id],
    );
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const casal = await makeSplitRule(ws, {
      method: 'percent',
      participants: [
        { person_id: rows[0]!.id, percent: 60 },
        { person_id: parceira.id, percent: 40 },
      ],
    });
    const tpl = await makeRecurringTemplate(ws, {
      starts_on_month: '2026-01-01',
      amount_cents: 65000,
      split_rule_id: casal.id,
    });

    await apply(ana, { wsId: ws.id, cycleId: dec.id });

    const [t] = await generated(tpl.id);
    const shares = await asOwner<{ person_id: string; amount_cents: number }>(
      `SELECT person_id, amount_cents FROM transaction_shares WHERE transaction_id = $1`,
      [t!.id],
    );
    expect(t!.split_rule_id).toBe(casal.id);
    expect(shares.rows).toEqual([{ person_id: parceira.id, amount_cents: 26000 }]);
  });

  it('ciclo fechado: nada', async () => {
    const { ana, ws } = await setup();
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    });
    const tpl = await makeRecurringTemplate(ws, { starts_on_month: '2026-01-01' });

    expect(await apply(ana, { wsId: ws.id, cycleId: nov.id })).toBe(0);

    expect(await generated(tpl.id)).toEqual([]);
  });

  it('modelo arquivado: nada', async () => {
    const { ana, ws, dec } = await setup();
    const tpl = await makeRecurringTemplate(ws, { starts_on_month: '2026-01-01', archived: true });

    expect(await apply(ana, { wsId: ws.id, cycleId: dec.id })).toBe(0);

    expect(await generated(tpl.id)).toEqual([]);
  });

  it('templateId aplica só esse modelo', async () => {
    const { ana, ws, dec } = await setup();
    const a = await makeRecurringTemplate(ws, { starts_on_month: '2026-01-01', description: 'A' });
    const b = await makeRecurringTemplate(ws, { starts_on_month: '2026-01-01', description: 'B' });

    expect(await apply(ana, { wsId: ws.id, cycleId: dec.id, templateId: b.id })).toBe(1);

    expect(await generated(a.id)).toEqual([]);
    expect(await generated(b.id)).toHaveLength(1);
  });

  it('ciclo de outro workspace: nada', async () => {
    const { ana, ws } = await setup();
    await makeRecurringTemplate(ws, { starts_on_month: '2026-01-01' });
    const bia = await makeRegisteredUser();
    const other = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2026-12-05', end_date: '2027-01-04' },
    );

    expect(await apply(ana, { wsId: ws.id, cycleId: other.id })).toBe(0);
  });
});
