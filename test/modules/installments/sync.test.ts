import { beforeEach, describe, expect, it } from 'vitest';
// Mesmos parsers de tipo da API (date como string, int8 como number) nas conexões do teste.
import '../../../src/db/pool.js';
import { syncInstallments, type SyncArgs } from '../../../src/modules/installments/sync.js';
import { asAppUser, asOwner, resetDb, asOwnerUnguarded } from '../../helpers/db.js';
import {
  makeAccount,
  makeCategory,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
} from '../../helpers/factories.js';

interface InstallmentRow {
  id: string;
  cycle_id: string;
  installment_number: number;
  type: string;
  account_id: string;
  category_id: string | null;
  split_rule_id: string | null;
  description: string;
  amount_cents: number;
  occurred_on: string;
  due_date: string | null;
  settled_at: Date | null;
  created_by: string | null;
  deleted_at: Date | null;
  notes: string | null;
}

describe('syncInstallments (BE-087)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  /** Ana com um cartão, ciclos de dez-26 a mai-27 (dia 5 ao dia 4) e o de nov-26 fechado. */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const card = await makeAccount(ws, {
      name: 'Inter',
      kind: 'credit_card',
      closing_day: 3,
      due_day: 10,
    });
    const cycle = (start: string, end: string, status: 'planned' | 'open' | 'closed' = 'planned') =>
      makeCycle(ws, { start_date: start, end_date: end, status });
    const nov = await cycle('2026-11-05', '2026-12-04', 'closed');
    const dec = await cycle('2026-12-05', '2027-01-04', 'open');
    const jan = await cycle('2027-01-05', '2027-02-04');
    const feb = await cycle('2027-02-05', '2027-03-04');
    const may = await cycle('2027-05-05', '2027-06-04');
    return { ana, ws, card, nov, dec, jan, feb, may };
  };

  /** Roda a sincronização como o usuário (RLS) e grava (COMMIT). */
  const sync = (user: { id: string }, args: SyncArgs) =>
    asAppUser(user.id, async (tx) => {
      const result = await syncInstallments(tx, args);
      await tx.query('COMMIT');
      return result;
    });

  const installments = async (planId: string, opts: { withDeleted?: boolean } = {}) =>
    (
      await asOwner<InstallmentRow>(
        `SELECT id, cycle_id, installment_number, type::text, account_id, category_id,
                split_rule_id, description, amount_cents, occurred_on::text, due_date::text,
                settled_at, created_by, deleted_at, notes
           FROM transactions
          WHERE installment_plan_id = $1 AND ($2 OR deleted_at IS NULL)
          ORDER BY occurred_on, installment_number, deleted_at NULLS LAST`,
        [planId, opts.withDeleted ?? false],
      )
    ).rows;

  const sharesOf = async (transactionId: string) =>
    (
      await asOwner<{ person_id: string; amount_cents: number }>(
        `SELECT person_id, amount_cents FROM transaction_shares WHERE transaction_id = $1`,
        [transactionId],
      )
    ).rows;

  it('plano 10x com 1ª em 2026-07, ciclo de 2026-12: cria a parcela 6 com os campos do plano', async () => {
    const { ana, ws, card, dec } = await setup();
    const cat = await makeCategory(ws, { name: 'Eletrônicos' });
    const plan = await makeInstallmentPlan(ws, {
      account_id: card.id,
      category_id: cat.id,
      first_reference_month: '2026-07-01',
      purchase_date: '2026-07-02',
    });

    const result = await sync(ana, { wsId: ws.id, cycleId: dec.id });

    expect(result).toEqual({ created: 1, updated: 0, deleted: 0 });
    expect(await installments(plan.id)).toEqual([
      expect.objectContaining({
        cycle_id: dec.id,
        installment_number: 6,
        type: 'expense',
        account_id: card.id,
        category_id: cat.id,
        split_rule_id: null,
        description: 'Notebook',
        amount_cents: 28063,
        occurred_on: '2026-12-05',
        due_date: null,
        settled_at: null,
        created_by: ana.id,
      }),
    ]);
  });

  it('ciclo depois da última parcela (n = 11) não cria', async () => {
    const { ana, ws, card, may } = await setup();
    const plan = await makeInstallmentPlan(ws, {
      account_id: card.id,
      first_reference_month: '2026-07-01',
    });

    const result = await sync(ana, { wsId: ws.id, cycleId: may.id });

    expect(result).toEqual({ created: 0, updated: 0, deleted: 0 });
    expect(await installments(plan.id)).toEqual([]);
  });

  it('com planId: gera nos ciclos open e planned do intervalo, nunca no fechado', async () => {
    const { ana, ws, card, dec, jan, feb } = await setup();
    const plan = await makeInstallmentPlan(ws, {
      account_id: card.id,
      first_reference_month: '2026-11-01',
      installments_count: 3,
    });

    const result = await sync(ana, { wsId: ws.id, planId: plan.id });

    expect(result).toEqual({ created: 2, updated: 0, deleted: 0 });
    const rows = await installments(plan.id);
    expect(rows.map((r) => [r.cycle_id, r.installment_number])).toEqual([
      [dec.id, 2],
      [jan.id, 3],
    ]);
    expect(rows.some((r) => r.cycle_id === feb.id)).toBe(false);
  });

  it('idempotente: rodar duas vezes deixa um lançamento por parcela', async () => {
    const { ana, ws, card, dec } = await setup();
    const plan = await makeInstallmentPlan(ws, {
      account_id: card.id,
      first_reference_month: '2026-07-01',
    });

    await sync(ana, { wsId: ws.id, cycleId: dec.id });
    const again = await sync(ana, { wsId: ws.id, cycleId: dec.id });
    const all = await sync(ana, { wsId: ws.id, planId: plan.id, mode: 'sync' });

    expect(again).toEqual({ created: 0, updated: 0, deleted: 0 });
    expect(all).toEqual({ created: 2, updated: 0, deleted: 0 }); // jan e fev; dez já existia
    expect((await installments(plan.id)).map((r) => r.installment_number)).toEqual([6, 7, 8]);
  });

  it('plano com regra 60/40 grava a parte da parceira em cada parcela', async () => {
    const { ana, ws, card } = await setup();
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
    const plan = await makeInstallmentPlan(ws, {
      account_id: card.id,
      split_rule_id: casal.id,
      first_reference_month: '2026-12-01',
      installment_amount_cents: 10000,
      installments_count: 3,
    });

    await sync(ana, { wsId: ws.id, planId: plan.id });

    const rowsInst = await installments(plan.id);
    expect(rowsInst).toHaveLength(3);
    for (const t of rowsInst) {
      expect(t.split_rule_id).toBe(casal.id);
      expect(await sharesOf(t.id)).toEqual([{ person_id: parceira.id, amount_cents: 4000 }]);
    }
  });

  it('ciclo fechado fica intocado, mesmo pedido pelo cycleId ou em modo sync', async () => {
    const { ana, ws, card, nov } = await setup();
    const plan = await makeInstallmentPlan(ws, {
      account_id: card.id,
      first_reference_month: '2026-11-01',
      installments_count: 1,
    });
    // Parcela antiga no ciclo fechado, com valor diferente do plano.
    await asOwnerUnguarded(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description, amount_cents,
                                 occurred_on, installment_plan_id, installment_number)
       VALUES ($1, $2, 'expense', $3, 'Antigo', 999, '2026-11-05', $4, 1)`,
      [ws.id, nov.id, card.id, plan.id],
    );

    expect(await sync(ana, { wsId: ws.id, cycleId: nov.id })).toEqual({
      created: 0,
      updated: 0,
      deleted: 0,
    });
    expect(await sync(ana, { wsId: ws.id, planId: plan.id, mode: 'sync' })).toEqual({
      created: 0,
      updated: 0,
      deleted: 0,
    });
    expect(await installments(plan.id)).toEqual([
      expect.objectContaining({ cycle_id: nov.id, description: 'Antigo', amount_cents: 999 }),
    ]);
  });

  it('empréstimo com due_day 15: due_date no dia 15 do ciclo, pendente e no checklist', async () => {
    const { ana, ws, dec, jan } = await setup();
    const loan = await makeAccount(ws, { name: 'nu empr', kind: 'loan', due_day: 15 });
    const plan = await makeInstallmentPlan(ws, {
      account_id: loan.id,
      description: 'Empréstimo Nubank',
      first_reference_month: '2026-12-01',
      installments_count: 2,
      installment_amount_cents: 50000,
    });

    await sync(ana, { wsId: ws.id, planId: plan.id });

    const rows = await installments(plan.id);
    expect(rows.map((r) => [r.cycle_id, r.due_date, r.settled_at])).toEqual([
      [dec.id, '2026-12-15', null],
      [jan.id, '2027-01-15', null],
    ]);
    const checklist = await asOwner<{
      due_date: string;
      amount_cents: number;
      is_settled: boolean;
    }>(
      `SELECT due_date::text, amount_cents::int AS amount_cents, is_settled FROM cycle_checklist
        WHERE cycle_id = $1 AND item_kind = 'transaction' AND item_id = $2`,
      [dec.id, rows[0]!.id],
    );
    expect(checklist.rows).toEqual([
      { due_date: '2026-12-15', amount_cents: 50000, is_settled: false },
    ]);
  });

  it('purchase_date dentro do ciclo da parcela 1: occurred_on = purchase_date', async () => {
    const { ana, ws, card, dec, jan } = await setup();
    const plan = await makeInstallmentPlan(ws, {
      account_id: card.id,
      first_reference_month: '2026-12-01',
      installments_count: 2,
      purchase_date: '2026-12-20',
    });

    await sync(ana, { wsId: ws.id, planId: plan.id });

    expect((await installments(plan.id)).map((r) => [r.cycle_id, r.occurred_on])).toEqual([
      [dec.id, '2026-12-20'],
      [jan.id, '2027-01-05'],
    ]);
  });

  it('plano cancelado não gera', async () => {
    const { ana, ws, card, dec } = await setup();
    const plan = await makeInstallmentPlan(ws, {
      account_id: card.id,
      first_reference_month: '2026-12-01',
      cancelled: true,
    });

    expect(await sync(ana, { wsId: ws.id, cycleId: dec.id })).toMatchObject({ created: 0 });
    expect(await installments(plan.id)).toEqual([]);
  });

  describe('modo sync', () => {
    it('valor mudou: atualiza as parcelas e as partes; modo generate não atualiza', async () => {
      const { ana, ws, card } = await setup();
      const plan = await makeInstallmentPlan(ws, {
        account_id: card.id,
        first_reference_month: '2026-12-01',
        installments_count: 2,
      });
      await sync(ana, { wsId: ws.id, planId: plan.id });
      await asOwner(
        `UPDATE installment_plans SET installment_amount_cents = 30000, description = 'Notebook novo'
          WHERE id = $1`,
        [plan.id],
      );

      expect(await sync(ana, { wsId: ws.id, planId: plan.id })).toEqual({
        created: 0,
        updated: 0,
        deleted: 0,
      });
      expect(await sync(ana, { wsId: ws.id, planId: plan.id, mode: 'sync' })).toEqual({
        created: 0,
        updated: 2,
        deleted: 0,
      });
      expect((await installments(plan.id)).map((r) => [r.amount_cents, r.description])).toEqual([
        [30000, 'Notebook novo'],
        [30000, 'Notebook novo'],
      ]);
    });

    it('installments_count diminuiu: exclui (suave) as parcelas que sobraram', async () => {
      const { ana, ws, card, dec } = await setup();
      const plan = await makeInstallmentPlan(ws, {
        account_id: card.id,
        first_reference_month: '2026-12-01',
        installments_count: 3,
      });
      await sync(ana, { wsId: ws.id, planId: plan.id });
      await asOwner(`UPDATE installment_plans SET installments_count = 1 WHERE id = $1`, [plan.id]);

      const result = await sync(ana, { wsId: ws.id, planId: plan.id, mode: 'sync' });

      expect(result).toEqual({ created: 0, updated: 0, deleted: 2 });
      expect((await installments(plan.id)).map((r) => [r.cycle_id, r.installment_number])).toEqual([
        [dec.id, 1],
      ]);
      const all = await installments(plan.id, { withDeleted: true });
      expect(all.filter((r) => r.deleted_at !== null)).toHaveLength(2);
    });

    it('first_reference_month mudou: números corretos sem violar o índice único', async () => {
      const { ana, ws, card, dec, jan, feb } = await setup();
      const plan = await makeInstallmentPlan(ws, {
        account_id: card.id,
        first_reference_month: '2026-12-01',
        installments_count: 4,
      });
      await sync(ana, { wsId: ws.id, planId: plan.id });
      // dez=1, jan=2, fev=3. A 1ª passa para nov: dez=2, jan=3, fev=4 (cada número novo já
      // existia em outro ciclo antes da mudança).
      await asOwner(
        `UPDATE installment_plans SET first_reference_month = '2026-11-01' WHERE id = $1`,
        [plan.id],
      );

      const result = await sync(ana, { wsId: ws.id, planId: plan.id, mode: 'sync' });

      expect(result).toEqual({ created: 0, updated: 3, deleted: 0 });
      expect((await installments(plan.id)).map((r) => [r.cycle_id, r.installment_number])).toEqual([
        [dec.id, 2],
        [jan.id, 3],
        [feb.id, 4],
      ]);
    });

    it('preserva notes e o occurred_on editado pelo usuário', async () => {
      const { ana, ws, card } = await setup();
      const plan = await makeInstallmentPlan(ws, {
        account_id: card.id,
        first_reference_month: '2026-12-01',
        installments_count: 1,
      });
      await sync(ana, { wsId: ws.id, planId: plan.id });
      await asOwner(
        `UPDATE transactions SET occurred_on = '2026-12-18', notes = 'loja física'
          WHERE installment_plan_id = $1`,
        [plan.id],
      );
      await asOwner(`UPDATE installment_plans SET installment_amount_cents = 100 WHERE id = $1`, [
        plan.id,
      ]);

      await sync(ana, { wsId: ws.id, planId: plan.id, mode: 'sync' });

      expect(await installments(plan.id)).toEqual([
        expect.objectContaining({
          amount_cents: 100,
          occurred_on: '2026-12-18',
          notes: 'loja física',
        }),
      ]);
    });

    it('purchase_date mudou: occurred_on gerado acompanha', async () => {
      const { ana, ws, card } = await setup();
      const plan = await makeInstallmentPlan(ws, {
        account_id: card.id,
        first_reference_month: '2026-12-01',
        installments_count: 1,
        purchase_date: '2026-12-10',
      });
      await sync(ana, { wsId: ws.id, planId: plan.id });
      await asOwner(`UPDATE installment_plans SET purchase_date = '2026-12-12' WHERE id = $1`, [
        plan.id,
      ]);

      const result = await sync(ana, {
        wsId: ws.id,
        planId: plan.id,
        mode: 'sync',
        previousPurchaseDate: '2026-12-10',
      });

      expect(result).toMatchObject({ updated: 1 });
      expect((await installments(plan.id))[0]!.occurred_on).toBe('2026-12-12');
    });
  });
});
