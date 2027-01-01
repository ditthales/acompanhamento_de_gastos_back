import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { applyRecurring } from '../../../src/modules/recurring/apply.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  makeAccount,
  makeCategory,
  makeCycle,
  makePerson,
  makeRecurringTemplate,
  makeRegisteredUser,
  makeSplitRule,
} from '../../helpers/factories.js';

interface Template {
  id: string;
  type: string;
  description: string;
  amount_cents: number;
  account_id: string | null;
  category_id: string | null;
  day_of_month: number | null;
  starts_on_month: string;
  ends_on_month: string | null;
  archived_at: string | null;
  is_active_now: boolean;
}

interface Updated {
  template: Template;
  updated_transactions: number;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

interface Row {
  id: string;
  cycle_id: string;
  description: string;
  amount_cents: number;
  account_id: string | null;
  split_rule_id: string | null;
  occurred_on: string;
  due_date: string | null;
  settled_at: Date | null;
}

describe('PATCH {ws}/recurring-templates/{id} (BE-092)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /**
   * Ciclos nov-26 (fechado), dez-26 (aberto, 05/12 a 04/01) e jan-27 (planejado). Condomínio de
   * R$ 650 no dia 10, na conta Itaú, criado pela API: gera em dez e jan. O de jan já foi pago; nov
   * (fechado) tem um lançamento antigo do modelo.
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
    const itau = await makeAccount(ws, { name: 'Itaú' });
    const moradia = await makeCategory(ws, { name: 'Moradia', code: 'ZMO' });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const me = (
      await asOwner<{ id: string }>('SELECT id FROM people WHERE workspace_id = $1 AND is_self', [
        ws.id,
      ])
    ).rows[0]!;
    const casal = await makeSplitRule(ws, {
      method: 'percent',
      participants: [
        { person_id: me.id, percent: 60 },
        { person_id: parceira.id, percent: 40 },
      ],
    });

    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws.id}/recurring-templates`,
      headers: await login(ana),
      payload: {
        type: 'expense',
        description: 'Condomínio',
        amount_cents: 65000,
        account_id: itau.id,
        category_id: moradia.id,
        day_of_month: 10,
        starts_on_month: '2026-11-01',
      },
    });
    expect(res.statusCode).toBe(201);
    const template = res.json<{ template: Template }>().template;

    await asOwner(
      `UPDATE transactions SET settled_at = now() WHERE recurring_template_id = $1 AND cycle_id = $2`,
      [template.id, jan.id],
    );
    await asOwnerUnguarded(
      `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents,
                                 account_id, category_id, recurring_template_id, occurred_on,
                                 due_date)
       VALUES ($1, $2, 'expense', 'Condomínio', 65000, $3, $4, $5, '2026-11-10', '2026-11-10')`,
      [ws.id, nov.id, itau.id, moradia.id, template.id],
    );
    return { ana, ws, nov, dec, jan, itau, moradia, parceira, casal, template };
  };

  const patch = async (user: { id: string }, wsId: string, id: string, body: unknown) =>
    app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${wsId}/recurring-templates/${id}`,
      headers: await login(user),
      payload: body as Record<string, unknown>,
    });

  /** Lançamentos do modelo, por ciclo. */
  const generated = async (templateId: string) =>
    new Map(
      (
        await asOwner<Row>(
          `SELECT id, cycle_id, description, amount_cents, account_id, split_rule_id,
                  occurred_on::text, due_date::text, settled_at
             FROM transactions WHERE recurring_template_id = $1`,
          [templateId],
        )
      ).rows.map((r) => [r.cycle_id, r]),
    );

  const shares = async (transactionId: string) =>
    (
      await asOwner<{ person_id: string; amount_cents: number }>(
        `SELECT person_id, amount_cents::int8 AS amount_cents
           FROM transaction_shares WHERE transaction_id = $1`,
        [transactionId],
      )
    ).rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) }));

  it('sem apply_to_pending: o ciclo atual não muda; o ciclo criado depois nasce com 700', async () => {
    const s = await setup();

    const res = await patch(s.ana, s.ws.id, s.template.id, { amount_cents: 70000 });

    expect(res.statusCode).toBe(200);
    expect(res.json<Updated>()).toEqual({
      template: { ...s.template, amount_cents: 70000 },
      updated_transactions: 0,
    });
    const rows = await generated(s.template.id);
    expect(rows.get(s.dec.id)?.amount_cents).toBe(65000);
    expect(rows.get(s.jan.id)?.amount_cents).toBe(65000);

    const feb = await makeCycle(s.ws, { start_date: '2027-02-05', end_date: '2027-03-04' });
    await asAppUser(s.ana.id, async (tx) => {
      await applyRecurring(tx, { wsId: s.ws.id, cycleId: feb.id });
      await tx.query('COMMIT');
    });
    expect((await generated(s.template.id)).get(feb.id)).toMatchObject({
      amount_cents: 70000,
      due_date: '2027-02-10',
    });
  });

  it('com apply_to_pending: muda só o pendente; pago e ciclo fechado não mudam', async () => {
    const s = await setup();
    const before = await generated(s.template.id);

    const res = await patch(s.ana, s.ws.id, s.template.id, {
      amount_cents: 70000,
      description: 'Condomínio (reajuste)',
      apply_to_pending: true,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json<Updated>().updated_transactions).toBe(1);
    const after = await generated(s.template.id);
    expect(after.get(s.dec.id)).toMatchObject({
      amount_cents: 70000,
      description: 'Condomínio (reajuste)',
      due_date: '2026-12-10',
      settled_at: null,
    });
    expect(after.get(s.jan.id)).toEqual(before.get(s.jan.id));
    expect(after.get(s.nov.id)).toEqual(before.get(s.nov.id));
  });

  it('com apply_to_pending: recalcula vencimento pelo dia novo e partes pela regra', async () => {
    const s = await setup();

    const res = await patch(s.ana, s.ws.id, s.template.id, {
      day_of_month: 15,
      split_rule_id: s.casal.id,
      apply_to_pending: true,
    });

    expect(res.statusCode).toBe(200);
    const dec = (await generated(s.template.id)).get(s.dec.id)!;
    expect(dec).toMatchObject({
      due_date: '2026-12-15',
      occurred_on: '2026-12-15',
      split_rule_id: s.casal.id,
    });
    expect(await shares(dec.id)).toEqual([{ person_id: s.parceira.id, amount_cents: 26000 }]);
  });

  it('no cartão, pendente é a fatura do ciclo sem pagamento; vencimento fica nulo', async () => {
    const s = await setup();
    const inter = await makeAccount(s.ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    // Leva os lançamentos para o cartão; a fatura de jan está paga, a de dez não.
    await asOwner(
      `UPDATE transactions SET account_id = $2, settled_at = NULL, due_date = NULL
        WHERE recurring_template_id = $1 AND cycle_id <> $3`,
      [s.template.id, inter.id, s.nov.id],
    );
    await asOwner(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, settled_at)
       VALUES ($1, $2, $3, now()), ($1, $2, $4, NULL)`,
      [s.ws.id, inter.id, s.jan.id, s.dec.id],
    );

    const res = await patch(s.ana, s.ws.id, s.template.id, {
      account_id: inter.id,
      amount_cents: 70000,
      apply_to_pending: true,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json<Updated>().updated_transactions).toBe(1);
    const rows = await generated(s.template.id);
    expect(rows.get(s.dec.id)).toMatchObject({
      amount_cents: 70000,
      due_date: null,
      occurred_on: '2026-12-05',
    });
    expect(rows.get(s.jan.id)?.amount_cents).toBe(65000);
  });

  it('archived: false desarquiva', async () => {
    const s = await setup();
    await asOwner('UPDATE recurring_templates SET archived_at = now() WHERE id = $1', [
      s.template.id,
    ]);

    const res = await patch(s.ana, s.ws.id, s.template.id, { archived: false });

    expect(res.statusCode).toBe(200);
    expect(res.json<Updated>().template).toMatchObject({ archived_at: null, is_active_now: true });
  });

  it('corpo vazio devolve o modelo sem mudar nada', async () => {
    const s = await setup();

    const res = await patch(s.ana, s.ws.id, s.template.id, {});

    expect(res.statusCode).toBe(200);
    expect(res.json<Updated>()).toEqual({ template: s.template, updated_transactions: 0 });
  });

  it('valida o estado final', async () => {
    const s = await setup();
    const old = await makeAccount(s.ws, { name: 'Antiga', archived: true });
    const income = await makeRecurringTemplate(s.ws, {
      type: 'income',
      description: 'Salário',
      starts_on_month: '2026-12-01',
    });

    // Fim antes do início (início atual 2026-11).
    let res = await patch(s.ana, s.ws.id, s.template.id, { ends_on_month: '2026-10-01' });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'ends_on_month', issue: 'must not be before starts_on_month' },
    ]);

    res = await patch(s.ana, s.ws.id, income.id, { split_rule_id: s.casal.id });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'split_rule_id', issue: 'income_cannot_be_split' },
    ]);

    // Trocar para receita com categoria só de despesa.
    const despesa = await makeCategory(s.ws, { name: 'Só despesa', code: 'ZSD', scope: 'expense' });
    await patch(s.ana, s.ws.id, s.template.id, { category_id: despesa.id });
    res = await patch(s.ana, s.ws.id, s.template.id, { type: 'income' });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'category_id', issue: 'category_scope_mismatch' },
    ]);

    res = await patch(s.ana, s.ws.id, s.template.id, { account_id: old.id });
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([
      { field: 'account_id', issue: 'archived_reference' },
    ]);

    res = await patch(s.ana, s.ws.id, s.template.id, { archived: true });
    expect(res.statusCode).toBe(400);
  });

  it('referência arquivada que não mudou não impede editar', async () => {
    const s = await setup();
    await asOwner('UPDATE accounts SET archived_at = now() WHERE id = $1', [s.itau.id]);

    const res = await patch(s.ana, s.ws.id, s.template.id, { description: 'Condomínio novo' });

    expect(res.statusCode).toBe(200);
  });

  it('modelo inexistente ou de outro workspace dá 404', async () => {
    const s = await setup();
    const other = await makeRegisteredUser();
    const foreign = await makeRecurringTemplate(
      { id: other.workspaceId },
      { starts_on_month: '2026-12-01' },
    );

    const res = await patch(s.ana, s.ws.id, foreign.id, { amount_cents: 100 });

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
  });
});
