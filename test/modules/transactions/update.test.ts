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

interface Tx {
  id: string;
  cycle_id: string;
  type: string;
  account_id: string | null;
  category_id: string | null;
  description: string;
  amount_cents: number;
  occurred_on: string;
  due_date: string | null;
  settled_at: string | null;
  is_settled: boolean;
  split_rule_id: string | null;
  shares: { person_id: string; person_name: string; amount_cents: number }[];
  my_amount_cents: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
  [k: string]: unknown;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string; [k: string]: unknown }[] };
}

describe('PATCH {ws}/transactions/{id} (BE-073)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /**
   * nov-26 (fechado), dez-26 (aberto) e jan-27 (planejado). Inter (cartão), Itaú (débito), conta
   * arquivada. Restaurante, Salário (receita), categoria arquivada. Parceira, Mãe, "eu". Regra
   * "Casal": eu 60%, Parceira 40%; "Meio a meio": 50/50.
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
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const itau = await makeAccount(ws, { name: 'Itaú' });
    const restaurante = await makeCategory(ws, { name: 'Restaurante', code: 'ZRE' });
    const salario = await makeCategory(ws, { name: 'Salário', code: 'ZSA', scope: 'income' });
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
    const meio = await makeSplitRule(ws, {
      name: 'Meio a meio',
      method: 'equal',
      participants: [{ person_id: me.id }, { person_id: parceira.id }],
    });
    return {
      ana,
      ws,
      nov,
      dec,
      jan,
      inter,
      itau,
      restaurante,
      salario,
      parceira,
      mae,
      me,
      casal,
      meio,
    };
  };

  type Setup = Awaited<ReturnType<typeof setup>>;

  const create = async (s: Setup, payload: Record<string, unknown>) => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${s.ws.id}/transactions`,
      headers: await login(s.ana),
      payload: { type: 'expense', description: 'Compra', occurred_on: '2026-12-10', ...payload },
    });
    expect(res.statusCode).toBe(201);
    return res.json<Tx>();
  };

  const patch = async (
    user: { id: string },
    workspaceId: string,
    id: string,
    payload: Record<string, unknown>,
  ) =>
    app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${workspaceId}/transactions/${id}`,
      headers: await login(user),
      payload,
    });

  const update = (s: Setup, id: string, payload: Record<string, unknown>) =>
    patch(s.ana, s.ws.id, id, payload);

  const expectRule = (
    res: { statusCode: number; json: <T>() => T },
    expected: { field?: string; issue: string; [k: string]: unknown }[],
  ) => {
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.code).toBe('BUSINESS_RULE');
    expect(res.json<ErrorBody>().error.details).toEqual(
      expected.map((e): unknown => expect.objectContaining(e)),
    );
  };

  /** Jantar 240,00 no Inter com a regra Casal. */
  const jantar = (s: Setup) =>
    create(s, {
      description: 'Jantar aniversário',
      amount_cents: 24000,
      occurred_on: '2026-12-12',
      account_id: s.inter.id,
      category_id: s.restaurante.id,
      split_rule_id: s.casal.id,
    });

  describe('divisão', () => {
    it('mudar o valor recalcula as partes pela regra (parceira 10400, eu 15600)', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, { amount_cents: 26000 });

      expect(res.statusCode).toBe(200);
      expect(res.json<Tx>()).toMatchObject({
        amount_cents: 26000,
        split_rule_id: s.casal.id,
        shares: [{ person_id: s.parceira.id, amount_cents: 10400 }],
        my_amount_cents: 15600,
      });
    });

    it('trocar a regra recalcula as partes', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, { split_rule_id: s.meio.id });

      expect(res.json<Tx>()).toMatchObject({
        split_rule_id: s.meio.id,
        shares: [{ person_id: s.parceira.id, amount_cents: 12000 }],
        my_amount_cents: 12000,
      });
    });

    it('split_rule_id: null e shares: [] → sem partes, my_amount_cents = valor', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, { split_rule_id: null, shares: [] });

      expect(res.statusCode).toBe(200);
      expect(res.json<Tx>()).toMatchObject({
        split_rule_id: null,
        shares: [],
        my_amount_cents: 24000,
      });
    });

    it('split_rule_id: null sozinho também tira as partes da regra', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, { split_rule_id: null });

      expect(res.json<Tx>()).toMatchObject({ split_rule_id: null, shares: [] });
    });

    it('shares manuais substituem a regra', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, {
        shares: [{ person_id: s.mae.id, amount_cents: 4000 }],
      });

      expect(res.statusCode).toBe(200);
      expect(res.json<Tx>()).toMatchObject({
        split_rule_id: null,
        shares: [{ person_id: s.mae.id, amount_cents: 4000 }],
        my_amount_cents: 20000,
      });
    });

    it('partes manuais de 100,00 em 150,00; valor para 80,00 sem shares → shares_exceed_amount', async () => {
      const s = await setup();
      const t = await create(s, {
        amount_cents: 15000,
        shares: [{ person_id: s.mae.id, amount_cents: 10000 }],
      });

      const res = await update(s, t.id, { amount_cents: 8000 });

      expectRule(res, [{ field: 'shares', issue: 'shares_exceed_amount' }]);
      const again = await update(s, t.id, {
        amount_cents: 8000,
        shares: [{ person_id: s.mae.id, amount_cents: 5000 }],
      });
      expect(again.statusCode).toBe(200);
      expect(again.json<Tx>().my_amount_cents).toBe(3000);
    });

    it('partes manuais que continuam válidas ficam como estão', async () => {
      const s = await setup();
      const t = await create(s, {
        amount_cents: 15000,
        shares: [{ person_id: s.mae.id, amount_cents: 10000 }],
      });

      const res = await update(s, t.id, { amount_cents: 12000 });

      expect(res.json<Tx>()).toMatchObject({
        shares: [{ person_id: s.mae.id, amount_cents: 10000 }],
        my_amount_cents: 2000,
      });
    });

    it('virar estorno com partes manuais positivas → share_sign', async () => {
      const s = await setup();
      const t = await create(s, {
        amount_cents: 15000,
        shares: [{ person_id: s.mae.id, amount_cents: 5000 }],
      });

      const res = await update(s, t.id, { amount_cents: -15000 });

      expectRule(res, [{ field: 'shares.0.amount_cents', issue: 'share_sign' }]);
    });

    it('split_rule_id e shares com conteúdo → split_and_shares', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, {
        split_rule_id: s.meio.id,
        shares: [{ person_id: s.mae.id, amount_cents: 1000 }],
      });

      expectRule(res, [{ field: 'shares', issue: 'split_and_shares' }]);
    });

    it('virar receita com regra → income_cannot_be_split', async () => {
      const s = await setup();
      const t = await create(s, { amount_cents: 1000, split_rule_id: s.casal.id });

      const res = await update(s, t.id, { type: 'income' });

      expectRule(res, [{ field: 'split_rule_id', issue: 'income_cannot_be_split' }]);
    });

    it('virar receita com partes manuais → income_cannot_be_split', async () => {
      const s = await setup();
      const t = await create(s, {
        amount_cents: 1000,
        shares: [{ person_id: s.mae.id, amount_cents: 500 }],
      });

      const res = await update(s, t.id, { type: 'income' });

      expectRule(res, [{ field: 'shares', issue: 'income_cannot_be_split' }]);
      const ok = await update(s, t.id, { type: 'income', shares: [] });
      expect(ok.statusCode).toBe(200);
      expect(ok.json<Tx>()).toMatchObject({ type: 'income', shares: [] });
    });

    it('receita com valor negativo no estado final → 400', async () => {
      const s = await setup();
      const t = await create(s, { type: 'income', amount_cents: 1000 });

      const res = await update(s, t.id, { amount_cents: -1000 });

      expect(res.statusCode).toBe(400);
      expect(res.json<ErrorBody>().error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: [{ field: 'amount_cents' }],
      });
    });
  });

  describe('ciclo', () => {
    it('mover para outro ciclo aberto/planejado', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, { cycle_id: s.jan.id });

      expect(res.statusCode).toBe(200);
      expect(res.json<Tx>().cycle_id).toBe(s.jan.id);
      const { rows } = await asOwner(
        'SELECT 1 FROM account_statements WHERE account_id = $1 AND cycle_id = $2',
        [s.inter.id, s.jan.id],
      );
      expect(rows).toHaveLength(1);
    });

    it('mover para ciclo fechado → 409 CYCLE_CLOSED', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, { cycle_id: s.nov.id });

      expect(res.statusCode).toBe(409);
      expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
    });

    it('editar lançamento de ciclo fechado → 409 CYCLE_CLOSED', async () => {
      const s = await setup();
      const { rows } = await asOwnerUnguarded<{ id: string }>(
        `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents,
                                   occurred_on)
         VALUES ($1, $2, 'expense', 'Antigo', 1000, '2026-11-10') RETURNING id`,
        [s.ws.id, s.nov.id],
      );

      const res = await update(s, rows[0]!.id, { notes: 'só uma nota' });

      expect(res.statusCode).toBe(409);
      expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
    });

    it('cycle_id inexistente → 422 INVALID_REFERENCE', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, { cycle_id: randomUUID() });

      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error).toMatchObject({
        code: 'INVALID_REFERENCE',
        details: [{ field: 'cycle_id', issue: 'not_found' }],
      });
    });
  });

  describe('parcela', () => {
    const parcela = async (s: Setup) => {
      const plan = await makeInstallmentPlan(s.ws, {
        account_id: s.inter.id,
        first_reference_month: '2026-07-01',
      });
      const { rows } = await asOwnerUnguarded<{ id: string }>(
        `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, description,
                                   amount_cents, occurred_on, installment_plan_id,
                                   installment_number)
         VALUES ($1, $2, 'expense', $3, 'Notebook', 28063, '2026-12-05', $4, 6) RETURNING id`,
        [s.ws.id, s.dec.id, s.inter.id, plan.id],
      );
      return rows[0]!.id;
    };

    it('amount_cents → 422 managed_by_installment_plan', async () => {
      const s = await setup();
      const id = await parcela(s);

      const res = await update(s, id, { amount_cents: 30000, notes: 'x' });

      expectRule(res, [{ issue: 'managed_by_installment_plan', fields: ['amount_cents'] }]);
    });

    it('notes e occurred_on → 200', async () => {
      const s = await setup();
      const id = await parcela(s);

      const res = await update(s, id, { notes: 'Black Friday', occurred_on: '2026-12-06' });

      expect(res.statusCode).toBe(200);
      expect(res.json<Tx>()).toMatchObject({
        notes: 'Black Friday',
        occurred_on: '2026-12-06',
        amount_cents: 28063,
        installment_plan_id: expect.any(String) as unknown,
      });
    });
  });

  describe('referências', () => {
    it('trocar a categoria por uma de receita numa despesa → category_scope_mismatch', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, { category_id: s.salario.id });

      expectRule(res, [{ field: 'category_id', issue: 'category_scope_mismatch' }]);
    });

    it('virar receita mantendo categoria de despesa → category_scope_mismatch', async () => {
      const s = await setup();
      const t = await create(s, { amount_cents: 1000, category_id: s.restaurante.id });

      const res = await update(s, t.id, { type: 'income' });

      expectRule(res, [{ field: 'category_id', issue: 'category_scope_mismatch' }]);
    });

    it('conta já arquivada que não mudou não impede editar a nota', async () => {
      const s = await setup();
      const t = await create(s, { amount_cents: 1000, account_id: s.itau.id });
      await asOwner('UPDATE accounts SET archived_at = now() WHERE id = $1', [s.itau.id]);

      const res = await update(s, t.id, { notes: 'conta antiga' });

      expect(res.statusCode).toBe(200);
      expect(res.json<Tx>().notes).toBe('conta antiga');
    });

    it('trocar para uma conta arquivada → archived_reference', async () => {
      const s = await setup();
      const old = await makeAccount(s.ws, { name: 'Antiga', archived: true });
      const t = await create(s, { amount_cents: 1000, account_id: s.itau.id });

      const res = await update(s, t.id, { account_id: old.id });

      expectRule(res, [{ field: 'account_id', issue: 'archived_reference' }]);
    });

    it('conta inexistente → INVALID_REFERENCE', async () => {
      const s = await setup();
      const t = await create(s, { amount_cents: 1000 });

      const res = await update(s, t.id, { account_id: randomUUID() });

      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error.code).toBe('INVALID_REFERENCE');
    });
  });

  describe('pagamento', () => {
    it('settled: true no cartão → settle_statement_instead', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, { settled: true });

      expectRule(res, [{ field: 'settled', issue: 'settle_statement_instead' }]);
    });

    it('mover do débito pago para o cartão zera settled_at', async () => {
      const s = await setup();
      const t = await create(s, { amount_cents: 1000, account_id: s.itau.id });
      expect(t.is_settled).toBe(true);

      const res = await update(s, t.id, { account_id: s.inter.id });

      expect(res.json<Tx>()).toMatchObject({ settled_at: null, is_settled: false });
    });

    it('sair do cartão sem due_date: nasce pago, como no POST', async () => {
      const s = await setup();
      const t = await jantar(s);

      const res = await update(s, t.id, { account_id: s.itau.id });

      expect(res.json<Tx>().is_settled).toBe(true);
    });

    it('settled informado fora do cartão; sem ele, mantém', async () => {
      const s = await setup();
      const t = await create(s, {
        amount_cents: 65000,
        account_id: s.itau.id,
        due_date: '2026-12-10',
      });
      expect(t.is_settled).toBe(false);

      const paid = await update(s, t.id, { settled: true });
      const kept = await update(s, t.id, { description: 'Condomínio dez' });
      const pending = await update(s, t.id, { settled: false });

      expect(paid.json<Tx>().is_settled).toBe(true);
      expect(kept.json<Tx>()).toMatchObject({
        is_settled: true,
        settled_at: paid.json<Tx>().settled_at,
      });
      expect(pending.json<Tx>().is_settled).toBe(false);
    });
  });

  it('atualiza updated_at e os campos simples', async () => {
    const s = await setup();
    const t = await jantar(s);

    const res = await update(s, t.id, {
      description: 'Jantar de aniversário',
      occurred_on: '2026-12-13',
      notes: 'com os amigos',
    });

    expect(res.statusCode).toBe(200);
    const u = res.json<Tx>();
    expect(u).toMatchObject({
      description: 'Jantar de aniversário',
      occurred_on: '2026-12-13',
      notes: 'com os amigos',
      amount_cents: 24000,
      shares: [{ person_id: s.parceira.id, amount_cents: 9600 }],
      created_at: t.created_at,
    });
    expect(new Date(u.updated_at).getTime()).toBeGreaterThan(new Date(t.updated_at).getTime());
  });

  it('corpo vazio → 200 sem mudanças', async () => {
    const s = await setup();
    const t = await jantar(s);

    const res = await update(s, t.id, {});

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>()).toMatchObject({ amount_cents: 24000, my_amount_cents: 14400 });
  });

  it.each([
    ['id', { id: randomUUID() }],
    ['installment_plan_id', { installment_plan_id: randomUUID() }],
    ['valor zero', { amount_cents: 0 }],
    ['descrição vazia', { description: '' }],
    [
      'pessoa repetida',
      {
        shares: [
          { person_id: '00000000-0000-4000-8000-000000000001', amount_cents: 1 },
          { person_id: '00000000-0000-4000-8000-000000000001', amount_cents: 1 },
        ],
      },
    ],
  ])('%s → 400', async (_name, payload) => {
    const s = await setup();
    const t = await jantar(s);

    const res = await update(s, t.id, payload);

    expect(res.statusCode).toBe(400);
  });

  it('excluído, inexistente ou de outro workspace → 404', async () => {
    const s = await setup();
    const t = await jantar(s);
    await asOwner('UPDATE transactions SET deleted_at = now() WHERE id = $1', [t.id]);
    const bia = await makeRegisteredUser();

    expect((await update(s, t.id, { notes: 'x' })).statusCode).toBe(404);
    expect((await update(s, randomUUID(), { notes: 'x' })).statusCode).toBe(404);
    expect((await patch(bia, bia.workspaceId, t.id, { notes: 'x' })).statusCode).toBe(404);
  });

  it('viewer → 403; editor → 200', async () => {
    const s = await setup();
    const t = await jantar(s);
    const viewer = await makeUser();
    const editor = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    await addMember(s.ws, editor, 'editor');

    expect((await patch(viewer, s.ws.id, t.id, { notes: 'x' })).statusCode).toBe(403);
    expect((await patch(editor, s.ws.id, t.id, { notes: 'x' })).statusCode).toBe(200);
  });

  it('o novo valor aparece na fatura e no saldo da parceira', async () => {
    const s = await setup();
    const t = await jantar(s);

    await update(s, t.id, { amount_cents: 26000 });

    const { rows } = await asOwner(
      `SELECT balance_cents::int FROM person_cycle_balances WHERE person_id = $1 AND cycle_id = $2`,
      [s.parceira.id, s.dec.id],
    );
    expect(rows).toEqual([{ balance_cents: 10400 }]);
    const statements = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${s.ws.id}/cycles/${s.dec.id}/statements`,
      headers: await login(s.ana),
    });
    expect(
      statements
        .json<{ items: { account_id: string; amount_cents: number }[] }>()
        .items.find((st) => st.account_id === s.inter.id)?.amount_cents,
    ).toBe(26000);
  });
});
