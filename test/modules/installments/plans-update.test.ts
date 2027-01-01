import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCategory,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
  makeUser,
} from '../../helpers/factories.js';

interface Result {
  plan: {
    id: string;
    description: string;
    account_id: string;
    category_id: string | null;
    split_rule_id: string | null;
    installment_amount_cents: number;
    installments_count: number;
    first_reference_month: string;
    last_reference_month: string;
    total_amount_cents: number | null;
    purchase_date: string | null;
    status: { state: string; current_number: number | null; remaining: number };
  };
  updated: number;
  created: number;
  deleted: number;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

interface Row {
  id: string;
  cycle_id: string;
  installment_number: number;
  amount_cents: number;
  description: string;
  account_id: string;
  category_id: string | null;
  split_rule_id: string | null;
  occurred_on: string;
  notes: string | null;
  deleted: boolean;
}

describe('PATCH {ws}/installment-plans/{id} (BE-083)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /**
   * Ciclos (dia 5 ao dia 4): nov-26 fechado, dez-26 aberto, jan-27 e fev-27 planejados. Cartões
   * Inter e Nubank, conta arquivada; categorias Eletrônicos, Casa e uma arquivada; regra 60/40.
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
    const feb = await makeCycle(ws, { start_date: '2027-02-05', end_date: '2027-03-04' });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const nubank = await makeAccount(ws, { name: 'Nubank', kind: 'credit_card', closing_day: 3 });
    const oldAccount = await makeAccount(ws, { name: 'Antiga', archived: true });
    const eletronicos = await makeCategory(ws, { name: 'Eletrônicos', code: 'ZEL' });
    const casa = await makeCategory(ws, { name: 'Casa', code: 'ZCA' });
    const oldCategory = await makeCategory(ws, { name: 'Velha', code: 'ZVE', archived: true });
    const parceira = await makePerson(ws, { name: 'Parceira' });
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
    return {
      ana,
      ws,
      nov,
      dec,
      jan,
      feb,
      inter,
      nubank,
      oldAccount,
      eletronicos,
      casa,
      oldCategory,
      parceira,
      casal,
    };
  };
  type S = Awaited<ReturnType<typeof setup>>;

  /**
   * Plano 12x de 28063 com a 1ª em jul/26, parcelas em nov (5ª, ciclo fechado, gravada antes do
   * fechamento), dez (6ª), jan (7ª) e fev (8ª).
   */
  const makePlan = async (s: S, body: Record<string, unknown> = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${s.ws.id}/installment-plans`,
      headers: await login(s.ana),
      payload: {
        description: 'Notebook',
        account_id: s.inter.id,
        category_id: s.eletronicos.id,
        installments_count: 12,
        installment_amount_cents: 28063,
        first_reference_month: '2026-07-01',
        ...body,
      },
    });
    expect(res.statusCode).toBe(201);
    const { plan } = res.json<{ plan: { id: string } }>();
    // A parcela do ciclo fechado: gerada quando nov ainda estava aberto.
    await asOwnerUnguarded(
      `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, category_id,
                                 description, amount_cents, occurred_on, installment_plan_id,
                                 installment_number)
       VALUES ($1, $2, 'expense', $3, $4, 'Notebook', 28063, '2026-11-05', $5, 5)`,
      [s.ws.id, s.nov.id, s.inter.id, s.eletronicos.id, plan.id],
    );
    return plan;
  };

  const patch = async (user: { id: string }, wsId: string, id: string, body: unknown) =>
    app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${wsId}/installment-plans/${id}`,
      headers: await login(user),
      payload: body as Record<string, unknown>,
    });

  const rows = async (planId: string, withDeleted = false) =>
    (
      await asOwner<Row>(
        `SELECT id, cycle_id, installment_number, amount_cents, description, account_id,
                category_id, split_rule_id, occurred_on::text, notes, deleted_at IS NOT NULL AS deleted
           FROM transactions
          WHERE installment_plan_id = $1 AND ($2 OR deleted_at IS NULL)
          ORDER BY occurred_on, installment_number, deleted_at NULLS FIRST`,
        [planId, withDeleted],
      )
    ).rows;

  const sharesOf = async (transactionId: string) =>
    (
      await asOwner<{ person_id: string; amount_cents: number }>(
        'SELECT person_id, amount_cents FROM transaction_shares WHERE transaction_id = $1',
        [transactionId],
      )
    ).rows;

  it('mudar o valor atualiza as parcelas dos ciclos abertos e planejados, não a do fechado', async () => {
    const s = await setup();
    const plan = await makePlan(s);

    const res = await patch(s.ana, s.ws.id, plan.id, { installment_amount_cents: 30000 });

    expect(res.statusCode).toBe(200);
    const body = res.json<Result>();
    expect(body).toMatchObject({ updated: 3, created: 0, deleted: 0 });
    expect(body.plan).toMatchObject({
      id: plan.id,
      installment_amount_cents: 30000,
      status: { state: 'active', current_number: 6, remaining: 6 },
    });
    expect((await rows(plan.id)).map((r) => [r.installment_number, r.amount_cents])).toEqual([
      [5, 28063],
      [6, 30000],
      [7, 30000],
      [8, 30000],
    ]);
  });

  it('descrição, conta, categoria e regra novas vão para as parcelas abertas, com as partes', async () => {
    const s = await setup();
    const plan = await makePlan(s);

    const res = await patch(s.ana, s.ws.id, plan.id, {
      description: 'Notebook Dell',
      account_id: s.nubank.id,
      category_id: s.casa.id,
      split_rule_id: s.casal.id,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json<Result>()).toMatchObject({
      updated: 3,
      plan: {
        description: 'Notebook Dell',
        account_id: s.nubank.id,
        category_id: s.casa.id,
        split_rule_id: s.casal.id,
      },
    });
    const [closed, ...open] = await rows(plan.id);
    expect(closed).toMatchObject({ description: 'Notebook', account_id: s.inter.id });
    for (const r of open) {
      expect(r).toMatchObject({
        description: 'Notebook Dell',
        account_id: s.nubank.id,
        category_id: s.casa.id,
        split_rule_id: s.casal.id,
      });
      expect(await sharesOf(r.id)).toEqual([{ person_id: s.parceira.id, amount_cents: 11225 }]);
    }
  });

  it('reduzir para 7 parcelas exclui (suave) a 8ª; aumentar de volta a recria', async () => {
    const s = await setup();
    const plan = await makePlan(s);

    const reduced = await patch(s.ana, s.ws.id, plan.id, { installments_count: 7 });

    expect(reduced.json<Result>()).toMatchObject({ updated: 0, created: 0, deleted: 1 });
    expect(reduced.json<Result>().plan.last_reference_month).toBe('2027-01-01');
    expect((await rows(plan.id)).map((r) => r.installment_number)).toEqual([5, 6, 7]);
    expect((await rows(plan.id, true)).filter((r) => r.deleted)).toEqual([
      expect.objectContaining({ cycle_id: s.feb.id, installment_number: 8 }),
    ]);

    const back = await patch(s.ana, s.ws.id, plan.id, { installments_count: 12 });

    expect(back.json<Result>()).toMatchObject({ updated: 0, created: 1, deleted: 0 });
    expect((await rows(plan.id)).map((r) => r.installment_number)).toEqual([5, 6, 7, 8]);
  });

  it('mês inicial um mês para trás: a parcela do ciclo atual passa de 6 para 7', async () => {
    const s = await setup();
    const plan = await makePlan(s);

    const res = await patch(s.ana, s.ws.id, plan.id, { first_reference_month: '2026-06-01' });

    expect(res.statusCode).toBe(200);
    expect(res.json<Result>()).toMatchObject({
      updated: 3,
      created: 0,
      deleted: 0,
      plan: { first_reference_month: '2026-06-01', status: { current_number: 7 } },
    });
    const current = await rows(plan.id);
    expect(current.map((r) => [r.cycle_id, r.installment_number])).toEqual([
      [s.nov.id, 5],
      [s.dec.id, 7],
      [s.jan.id, 8],
      [s.feb.id, 9],
    ]);
  });

  it('mês inicial para frente que repetiria o número da parcela do ciclo fechado → 422 (D-002)', async () => {
    const s = await setup();
    const plan = await makePlan(s);

    // Com a 1ª em ago/26, dez-26 seria a 5ª, mas a 5ª já está no ciclo fechado de nov.
    const res = await patch(s.ana, s.ws.id, plan.id, { first_reference_month: '2026-08-01' });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toEqual([
      {
        field: 'first_reference_month',
        issue: 'installment_number_in_closed_cycle',
        installment_number: 5,
      },
    ]);
    expect((await rows(plan.id)).map((r) => r.installment_number)).toEqual([5, 6, 7, 8]);
  });

  it('mês inicial para frente sem parcela em ciclo fechado: renumera', async () => {
    const s = await setup();
    const plan = await makePlan(s);
    await asOwnerUnguarded('DELETE FROM transactions WHERE cycle_id = $1', [s.nov.id]);

    const res = await patch(s.ana, s.ws.id, plan.id, { first_reference_month: '2026-08-01' });

    expect(res.json<Result>()).toMatchObject({
      updated: 3,
      plan: { status: { current_number: 5 } },
    });
    expect((await rows(plan.id)).map((r) => r.installment_number)).toEqual([5, 6, 7]);
  });

  it('mês inicial que tira parcelas do intervalo: as que saem são excluídas', async () => {
    const s = await setup();
    const plan = await makePlan(s, { installments_count: 3, first_reference_month: '2026-12-01' });

    // Com a 1ª em jan-27, a 3ª cai em mar-27 (sem ciclo) e dez-26 sai do intervalo.
    const res = await patch(s.ana, s.ws.id, plan.id, { first_reference_month: '2027-01-01' });

    expect(res.json<Result>()).toMatchObject({ deleted: 1, updated: 2, created: 0 });
    expect(
      (await rows(plan.id))
        .filter((r) => r.cycle_id !== s.nov.id)
        .map((r) => [r.cycle_id, r.installment_number]),
    ).toEqual([
      [s.jan.id, 1],
      [s.feb.id, 2],
    ]);
  });

  it('só o total recalcula a parcela; total null apaga o informativo', async () => {
    const s = await setup();
    const plan = await makePlan(s);

    const withTotal = await patch(s.ana, s.ws.id, plan.id, { total_amount_cents: 360000 });

    expect(withTotal.json<Result>().plan).toMatchObject({
      total_amount_cents: 360000,
      installment_amount_cents: 30000,
    });

    const cleared = await patch(s.ana, s.ws.id, plan.id, { total_amount_cents: null });

    expect(cleared.json<Result>().plan).toMatchObject({
      total_amount_cents: null,
      installment_amount_cents: 30000,
    });
  });

  it('mantém notes e o occurred_on editado pelo usuário; data de compra nova move a 1ª', async () => {
    const s = await setup();
    const plan = await makePlan(s, {
      installments_count: 3,
      first_reference_month: '2026-12-01',
      purchase_date: '2026-12-08',
    });
    const [first, second] = await rows(plan.id).then((r) =>
      r.filter((x) => x.cycle_id !== s.nov.id),
    );
    await asOwner(`UPDATE transactions SET notes = 'nota' WHERE id = $1`, [first!.id]);
    await asOwner(`UPDATE transactions SET occurred_on = '2027-01-20' WHERE id = $1`, [second!.id]);

    await patch(s.ana, s.ws.id, plan.id, { purchase_date: '2026-12-10', description: 'Sofá' });

    const after = (await rows(plan.id)).filter((x) => x.cycle_id !== s.nov.id);
    expect(after[0]).toMatchObject({
      occurred_on: '2026-12-10',
      notes: 'nota',
      description: 'Sofá',
    });
    expect(after[1]).toMatchObject({ occurred_on: '2027-01-20', description: 'Sofá' });
  });

  it('corpo vazio: 200 sem mudança', async () => {
    const s = await setup();
    const plan = await makePlan(s);

    const res = await patch(s.ana, s.ws.id, plan.id, {});

    expect(res.statusCode).toBe(200);
    expect(res.json<Result>()).toMatchObject({ updated: 0, created: 0, deleted: 0 });
  });

  describe('erros', () => {
    it('plano cancelado → 422 plan_cancelled', async () => {
      const s = await setup();
      const plan = await makeInstallmentPlan(s.ws, {
        account_id: s.inter.id,
        first_reference_month: '2026-12-01',
        cancelled: true,
      });

      const res = await patch(s.ana, s.ws.id, plan.id, { description: 'Outro' });

      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error.details).toEqual([{ issue: 'plan_cancelled' }]);
    });

    it('conta nova arquivada → account_archived; categoria nova arquivada → archived_reference', async () => {
      const s = await setup();
      const plan = await makePlan(s);

      const account = await patch(s.ana, s.ws.id, plan.id, { account_id: s.oldAccount.id });
      const category = await patch(s.ana, s.ws.id, plan.id, { category_id: s.oldCategory.id });

      expect(account.statusCode).toBe(422);
      expect(account.json<ErrorBody>().error.details).toEqual([
        { field: 'account_id', issue: 'account_archived' },
      ]);
      expect(category.statusCode).toBe(422);
      expect(category.json<ErrorBody>().error.details).toEqual([
        { field: 'category_id', issue: 'archived_reference' },
      ]);
    });

    it('conta e categoria arquivadas depois, sem mudar: a edição passa', async () => {
      const s = await setup();
      const plan = await makePlan(s);
      await asOwner('UPDATE accounts SET archived_at = now() WHERE id = $1', [s.inter.id]);
      await asOwner('UPDATE categories SET archived_at = now() WHERE id = $1', [s.eletronicos.id]);

      const res = await patch(s.ana, s.ws.id, plan.id, { description: 'Notebook velho' });

      expect(res.statusCode).toBe(200);
    });

    it('descrição com X/Y ou campo desconhecido → 400', async () => {
      const s = await setup();
      const plan = await makePlan(s);

      expect(
        (await patch(s.ana, s.ws.id, plan.id, { description: 'Notebook 6/12' })).statusCode,
      ).toBe(400);
      expect((await patch(s.ana, s.ws.id, plan.id, { current_installment: 6 })).statusCode).toBe(
        400,
      );
    });

    it('id que não existe ou de outro workspace → 404', async () => {
      const s = await setup();
      const other = await makeRegisteredUser();
      const card = await makeAccount({ id: other.workspaceId }, { name: 'Alheio' });
      const foreign = await makeInstallmentPlan(
        { id: other.workspaceId },
        { account_id: card.id, first_reference_month: '2026-12-01' },
      );

      expect((await patch(s.ana, s.ws.id, randomUUID(), {})).statusCode).toBe(404);
      expect((await patch(s.ana, s.ws.id, foreign.id, {})).statusCode).toBe(404);
    });

    it('nada muda quando falha', async () => {
      const s = await setup();
      const plan = await makePlan(s);

      await patch(s.ana, s.ws.id, plan.id, {
        installment_amount_cents: 1,
        account_id: s.oldAccount.id,
      });

      expect((await rows(plan.id)).map((r) => r.amount_cents)).toEqual([
        28063, 28063, 28063, 28063,
      ]);
    });
  });

  describe('permissões', () => {
    it('viewer → 403; editor → 200', async () => {
      const s = await setup();
      const plan = await makePlan(s);
      const viewer = await makeUser();
      const editor = await makeUser();
      await addMember(s.ws, viewer, 'viewer');
      await addMember(s.ws, editor, 'editor');

      expect((await patch(viewer, s.ws.id, plan.id, { description: 'X' })).statusCode).toBe(403);
      expect((await patch(editor, s.ws.id, plan.id, { description: 'X' })).statusCode).toBe(200);
    });

    it('sem acesso ao workspace → 404', async () => {
      const s = await setup();
      const plan = await makePlan(s);
      const stranger = await makeUser();

      const res = await patch(stranger, s.ws.id, plan.id, {});

      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
    });
  });
});
