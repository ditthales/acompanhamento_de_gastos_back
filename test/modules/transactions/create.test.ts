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
  counterparty_person_id: string | null;
  shares: { person_id: string; person_name: string; amount_cents: number }[];
  my_amount_cents: number;
  created_by: string | null;
  notes: string | null;
  [k: string]: unknown;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string; [k: string]: unknown }[] };
}

describe('POST {ws}/transactions (BE-071)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /**
   * nov-26 (fechado), dez-26 (aberto, 05/12 → 04/01) e jan-27 (planejado). Cartões Inter
   * (fecha dia 3, vence dia 10) e Nubank; conta Itaú; conta arquivada. Categorias Restaurante,
   * Moradia, Viagem, Uber, Salário (receita), Ajuste (ambas) e uma arquivada. Parceira, Mãe, uma
   * pessoa arquivada e "eu". Regra "Casal": eu 60%, Parceira 40%; e uma regra arquivada.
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
    const nubank = await makeAccount(ws, { name: 'Nubank', kind: 'credit_card', closing_day: 3 });
    const itau = await makeAccount(ws, { name: 'Itaú' });
    const oldAccount = await makeAccount(ws, { name: 'Antiga', archived: true });
    const restaurante = await makeCategory(ws, { name: 'Restaurante', code: 'ZRE' });
    const moradia = await makeCategory(ws, { name: 'Moradia', code: 'ZMO' });
    const viagem = await makeCategory(ws, { name: 'Viagem', code: 'ZVI' });
    const uber = await makeCategory(ws, { name: 'Uber', code: 'ZUB' });
    const salario = await makeCategory(ws, { name: 'Salário', code: 'ZSA', scope: 'income' });
    const ajuste = await makeCategory(ws, { name: 'Ajuste', code: 'ZAJ', scope: 'both' });
    const oldCategory = await makeCategory(ws, { name: 'Velha', code: 'ZVE', archived: true });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    const oldPerson = await makePerson(ws, { name: 'Ex-colega', archived: true });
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
    const oldRule = await makeSplitRule(ws, {
      name: 'Velha',
      method: 'equal',
      archived: true,
      participants: [{ person_id: me.id }, { person_id: parceira.id }],
    });
    return {
      ana,
      ws,
      nov,
      dec,
      jan,
      inter,
      nubank,
      itau,
      oldAccount,
      restaurante,
      moradia,
      viagem,
      uber,
      salario,
      ajuste,
      oldCategory,
      parceira,
      mae,
      oldPerson,
      me,
      casal,
      oldRule,
    };
  };

  type Setup = Awaited<ReturnType<typeof setup>>;

  const post = async (user: { id: string }, workspaceId: string, payload: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/transactions`,
      headers: await login(user),
      payload: payload as Record<string, unknown>,
    });

  const create = (s: Setup, payload: Record<string, unknown>) => post(s.ana, s.ws.id, payload);

  const details = (res: { json: <T>() => T }) => res.json<ErrorBody>().error.details;

  const expectRule = (
    res: { statusCode: number; json: <T>() => T },
    expected: { field?: string; issue: string; [k: string]: unknown }[],
  ) => {
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.code).toBe('BUSINESS_RULE');
    expect(details(res)).toEqual(expected.map((e): unknown => expect.objectContaining(e)));
  };

  const countTransactions = async (ws: { id: string }) =>
    Number(
      (
        await asOwner<{ n: string }>(
          'SELECT count(*) AS n FROM transactions WHERE workspace_id = $1',
          [ws.id],
        )
      ).rows[0]!.n,
    );

  describe('exemplos da especificação', () => {
    it('despesa dividida no cartão: parceira 9600, eu 14400', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Jantar aniversário',
        amount_cents: 24000,
        occurred_on: '2026-12-12',
        account_id: s.inter.id,
        category_id: s.restaurante.id,
        split_rule_id: s.casal.id,
      });

      expect(res.statusCode).toBe(201);
      const t = res.json<Tx>();
      expect(res.headers.location).toBe(`/v1/workspaces/${s.ws.id}/transactions/${t.id}`);
      expect(t).toMatchObject({
        cycle_id: s.dec.id,
        type: 'expense',
        account_id: s.inter.id,
        category_id: s.restaurante.id,
        description: 'Jantar aniversário',
        amount_cents: 24000,
        occurred_on: '2026-12-12',
        due_date: null,
        settled_at: null,
        is_settled: false,
        split_rule_id: s.casal.id,
        shares: [{ person_id: s.parceira.id, person_name: 'Parceira', amount_cents: 9600 }],
        my_amount_cents: 14400,
        created_by: s.ana.id,
      });
    });

    it('conta a vencer (condomínio com due_date): nasce pendente', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Condomínio',
        amount_cents: 65000,
        occurred_on: '2026-12-05',
        due_date: '2026-12-10',
        account_id: s.itau.id,
        category_id: s.moradia.id,
      });

      expect(res.statusCode).toBe(201);
      expect(res.json<Tx>()).toMatchObject({
        cycle_id: s.dec.id,
        due_date: '2026-12-10',
        settled_at: null,
        is_settled: false,
        shares: [],
        my_amount_cents: 65000,
      });
    });

    it('estorno: valor negativo na despesa', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Estorno passagem',
        amount_cents: -35000,
        occurred_on: '2026-12-14',
        account_id: s.nubank.id,
        category_id: s.viagem.id,
      });

      expect(res.statusCode).toBe(201);
      expect(res.json<Tx>()).toMatchObject({
        amount_cents: -35000,
        my_amount_cents: -35000,
        is_settled: false,
      });
    });

    it('Uber que a mãe usou (100% dela): mãe 2350, eu 0', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Uber mãe',
        amount_cents: 2350,
        occurred_on: '2026-12-13',
        account_id: s.inter.id,
        category_id: s.uber.id,
        shares: [{ person_id: s.mae.id, amount_cents: 2350 }],
      });

      expect(res.statusCode).toBe(201);
      expect(res.json<Tx>()).toMatchObject({
        split_rule_id: null,
        shares: [{ person_id: s.mae.id, person_name: 'Mãe', amount_cents: 2350 }],
        my_amount_cents: 0,
      });
    });

    it('receita com contraparte e id do cliente', async () => {
      const s = await setup();
      const id = randomUUID();

      const res = await create(s, {
        id,
        type: 'income',
        description: 'Salário',
        amount_cents: 900000,
        occurred_on: '2026-12-05',
        due_date: '2026-12-05',
        account_id: s.itau.id,
        category_id: s.salario.id,
        counterparty_person_id: s.parceira.id,
        notes: 'Empresa X',
      });

      expect(res.statusCode).toBe(201);
      expect(res.json<Tx>()).toMatchObject({
        id,
        type: 'income',
        counterparty_person_id: s.parceira.id,
        notes: 'Empresa X',
        is_settled: false,
        my_amount_cents: 900000,
      });
    });
  });

  describe('pagamento (settled_at)', () => {
    it('débito sem due_date nasce pago', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Padaria',
        amount_cents: 1500,
        occurred_on: '2026-12-06',
        account_id: s.itau.id,
      });

      expect(res.statusCode).toBe(201);
      const t = res.json<Tx>();
      expect(t.is_settled).toBe(true);
      expect(t.settled_at).not.toBeNull();
    });

    it('sem conta e sem due_date também nasce pago', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Feira',
        amount_cents: 3000,
        occurred_on: '2026-12-06',
      });

      expect(res.statusCode).toBe(201);
      expect(res.json<Tx>()).toMatchObject({ account_id: null, is_settled: true });
    });

    it('settled informado é respeitado fora do cartão', async () => {
      const s = await setup();

      const pending = await create(s, {
        type: 'expense',
        description: 'Pix pendente',
        amount_cents: 1000,
        occurred_on: '2026-12-06',
        account_id: s.itau.id,
        settled: false,
      });
      const paid = await create(s, {
        type: 'expense',
        description: 'Luz paga',
        amount_cents: 1000,
        occurred_on: '2026-12-06',
        due_date: '2026-12-15',
        account_id: s.itau.id,
        settled: true,
      });

      expect(pending.json<Tx>().is_settled).toBe(false);
      expect(paid.json<Tx>().is_settled).toBe(true);
    });

    it('cartão com settled: true → settle_statement_instead', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2026-12-06',
        account_id: s.inter.id,
        settled: true,
      });

      expectRule(res, [{ field: 'settled', issue: 'settle_statement_instead' }]);
      expect(await countTransactions(s.ws)).toBe(0);
    });

    it('cartão com settled: false é aceito (o pagamento é da fatura)', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2026-12-06',
        account_id: s.inter.id,
        settled: false,
      });

      expect(res.statusCode).toBe(201);
      expect(res.json<Tx>()).toMatchObject({ settled_at: null, is_settled: false });
    });
  });

  describe('ciclo', () => {
    it('sem cycle_id: usa o ciclo que contém a data', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2027-01-04',
        account_id: s.itau.id,
      });

      expect(res.json<Tx>().cycle_id).toBe(s.dec.id);
    });

    it('sem cycle_id: compra no cartão depois do fechamento cai no ciclo seguinte', async () => {
      const s = await setup();

      // dez-26 vai de 05/12 a 04/01; o Inter fecha dia 3, então a fatura de dez fecha 03/01.
      const res = await create(s, {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2027-01-04',
        account_id: s.inter.id,
      });

      expect(res.statusCode).toBe(201);
      expect(res.json<Tx>().cycle_id).toBe(s.jan.id);
    });

    it('cycle_id informado vence a sugestão', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2027-01-04',
        account_id: s.inter.id,
        cycle_id: s.dec.id,
      });

      expect(res.json<Tx>().cycle_id).toBe(s.dec.id);
    });

    it('data sem ciclo → no_cycle_for_date com o reference_month', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2027-03-10',
      });

      expectRule(res, [
        { field: 'occurred_on', issue: 'no_cycle_for_date', reference_month: '2027-03-01' },
      ]);
    });

    it('cartão depois do fechamento sem ciclo seguinte → no_cycle_for_date', async () => {
      const s = await setup();
      await asOwner('DELETE FROM cycles WHERE id = $1', [s.jan.id]);

      const res = await create(s, {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2027-01-04',
        account_id: s.inter.id,
      });

      expectRule(res, [{ issue: 'no_cycle_for_date', reference_month: '2027-01-01' }]);
    });

    it('ciclo fechado → 409 CYCLE_CLOSED', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2026-11-20',
      });

      expect(res.statusCode).toBe(409);
      expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
      expect(await countTransactions(s.ws)).toBe(0);
    });

    it('cycle_id inexistente → 422 INVALID_REFERENCE', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2026-12-10',
        cycle_id: randomUUID(),
      });

      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error).toMatchObject({
        code: 'INVALID_REFERENCE',
        details: [{ field: 'cycle_id', issue: 'not_found' }],
      });
    });

    it('cartão sem fatura no ciclo ganha a fatura', async () => {
      const s = await setup();

      const res = await create(s, {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2026-12-10',
        account_id: s.inter.id,
      });

      expect(res.statusCode).toBe(201);
      const { rows } = await asOwner(
        `SELECT closing_date::text, due_date::text FROM account_statements
         WHERE account_id = $1 AND cycle_id = $2`,
        [s.inter.id, s.dec.id],
      );
      expect(rows).toEqual([{ closing_date: '2027-01-03', due_date: '2027-01-04' }]);
    });
  });

  describe('referências', () => {
    const base = {
      type: 'expense',
      description: 'Compra',
      amount_cents: 1000,
      occurred_on: '2026-12-10',
    };

    it.each([['account_id'], ['category_id'], ['counterparty_person_id'], ['split_rule_id']])(
      '%s inexistente → 422 INVALID_REFERENCE',
      async (field) => {
        const s = await setup();

        const res = await create(s, { ...base, [field]: randomUUID() });

        expect(res.statusCode).toBe(422);
        expect(res.json<ErrorBody>().error).toMatchObject({
          code: 'INVALID_REFERENCE',
          details: [{ field, issue: 'not_found' }],
        });
      },
    );

    it('referências arquivadas → archived_reference em cada campo', async () => {
      const s = await setup();

      const res = await create(s, {
        ...base,
        account_id: s.oldAccount.id,
        category_id: s.oldCategory.id,
        counterparty_person_id: s.oldPerson.id,
        split_rule_id: s.oldRule.id,
      });

      expectRule(res, [
        { field: 'account_id', issue: 'archived_reference' },
        { field: 'category_id', issue: 'archived_reference' },
        { field: 'counterparty_person_id', issue: 'archived_reference' },
        { field: 'split_rule_id', issue: 'archived_reference' },
      ]);
    });

    it('categoria de receita numa despesa → category_scope_mismatch', async () => {
      const s = await setup();

      const res = await create(s, { ...base, category_id: s.salario.id });

      expectRule(res, [{ field: 'category_id', issue: 'category_scope_mismatch' }]);
    });

    it('categoria de despesa numa receita → category_scope_mismatch', async () => {
      const s = await setup();

      const res = await create(s, { ...base, type: 'income', category_id: s.moradia.id });

      expectRule(res, [{ field: 'category_id', issue: 'category_scope_mismatch' }]);
    });

    it('categoria "both" serve para despesa e receita', async () => {
      const s = await setup();

      const expense = await create(s, { ...base, category_id: s.ajuste.id });
      const income = await create(s, { ...base, type: 'income', category_id: s.ajuste.id });

      expect(expense.statusCode).toBe(201);
      expect(income.statusCode).toBe(201);
    });

    it('referência de outro workspace → INVALID_REFERENCE', async () => {
      const s = await setup();
      const bia = await makeRegisteredUser();
      const other = await makeAccount({ id: bia.workspaceId }, { name: 'Da Bia' });

      const res = await create(s, { ...base, account_id: other.id });

      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error.code).toBe('INVALID_REFERENCE');
    });
  });

  describe('divisão', () => {
    const base = {
      type: 'expense',
      description: 'Compra',
      amount_cents: 10000,
      occurred_on: '2026-12-10',
    };

    it('split_rule_id e shares juntos → split_and_shares', async () => {
      const s = await setup();

      const res = await create(s, {
        ...base,
        split_rule_id: s.casal.id,
        shares: [{ person_id: s.mae.id, amount_cents: 1000 }],
      });

      expectRule(res, [{ field: 'shares', issue: 'split_and_shares' }]);
    });

    it('receita com regra ou partes → income_cannot_be_split', async () => {
      const s = await setup();

      const withRule = await create(s, { ...base, type: 'income', split_rule_id: s.casal.id });
      const withShares = await create(s, {
        ...base,
        type: 'income',
        shares: [{ person_id: s.mae.id, amount_cents: 1000 }],
      });

      expectRule(withRule, [{ field: 'split_rule_id', issue: 'income_cannot_be_split' }]);
      expectRule(withShares, [{ field: 'shares', issue: 'income_cannot_be_split' }]);
    });

    it('partes maiores que o valor → shares_exceed_amount', async () => {
      const s = await setup();

      const res = await create(s, {
        ...base,
        shares: [
          { person_id: s.mae.id, amount_cents: 6000 },
          { person_id: s.parceira.id, amount_cents: 5000 },
        ],
      });

      expectRule(res, [{ field: 'shares', issue: 'shares_exceed_amount' }]);
    });

    it('partes iguais ao valor são aceitas', async () => {
      const s = await setup();

      const res = await create(s, {
        ...base,
        shares: [
          { person_id: s.mae.id, amount_cents: 6000 },
          { person_id: s.parceira.id, amount_cents: 4000 },
        ],
      });

      expect(res.statusCode).toBe(201);
      expect(res.json<Tx>().my_amount_cents).toBe(0);
    });

    it('parte com sinal diferente do valor → share_sign', async () => {
      const s = await setup();

      const res = await create(s, {
        ...base,
        shares: [{ person_id: s.mae.id, amount_cents: -1000 }],
      });

      expectRule(res, [{ field: 'shares.0.amount_cents', issue: 'share_sign' }]);
    });

    it('estorno dividido: partes negativas', async () => {
      const s = await setup();

      const res = await create(s, {
        ...base,
        amount_cents: -10000,
        shares: [{ person_id: s.parceira.id, amount_cents: -4000 }],
      });

      expect(res.statusCode).toBe(201);
      expect(res.json<Tx>().my_amount_cents).toBe(-6000);
    });

    it('"eu" nas partes → self_in_shares', async () => {
      const s = await setup();

      const res = await create(s, {
        ...base,
        shares: [{ person_id: s.me.id, amount_cents: 1000 }],
      });

      expectRule(res, [{ field: 'shares.0.person_id', issue: 'self_in_shares' }]);
    });

    it('pessoa arquivada nas partes → person_archived', async () => {
      const s = await setup();

      const res = await create(s, {
        ...base,
        shares: [{ person_id: s.oldPerson.id, amount_cents: 1000 }],
      });

      expectRule(res, [{ field: 'shares.0.person_id', issue: 'person_archived' }]);
    });

    it('pessoa inexistente nas partes → INVALID_REFERENCE', async () => {
      const s = await setup();

      const res = await create(s, {
        ...base,
        shares: [{ person_id: randomUUID(), amount_cents: 1000 }],
      });

      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error).toMatchObject({
        code: 'INVALID_REFERENCE',
        details: [{ field: 'shares.0.person_id', issue: 'not_found' }],
      });
    });

    it('pessoa repetida nas partes → 400', async () => {
      const s = await setup();

      const res = await create(s, {
        ...base,
        shares: [
          { person_id: s.mae.id, amount_cents: 1000 },
          { person_id: s.mae.id, amount_cents: 1000 },
        ],
      });

      expect(res.statusCode).toBe(400);
      expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    });

    it('shares vazio: sem partes', async () => {
      const s = await setup();

      const res = await create(s, { ...base, shares: [] });

      expect(res.statusCode).toBe(201);
      expect(res.json<Tx>()).toMatchObject({ shares: [], my_amount_cents: 10000 });
    });
  });

  describe('validação do corpo → 400', () => {
    const base = {
      type: 'expense',
      description: 'Compra',
      amount_cents: 1000,
      occurred_on: '2026-12-10',
    };

    it.each([
      ['installment_plan_id', { installment_plan_id: randomUUID() }],
      ['recurring_template_id', { recurring_template_id: randomUUID() }],
      ['valor zero', { amount_cents: 0 }],
      ['valor fracionado', { amount_cents: 10.5 }],
      ['valor acima do limite', { amount_cents: 100000000001 }],
      ['receita negativa', { type: 'income', amount_cents: -1000 }],
      ['descrição vazia', { description: '   ' }],
      ['descrição longa', { description: 'x'.repeat(141) }],
      ['data inválida', { occurred_on: '2026-02-30' }],
      ['tipo inválido', { type: 'transfer' }],
      ['parte zero', { shares: [{ person_id: randomUUID(), amount_cents: 0 }] }],
    ])('%s', async (_name, extra) => {
      const s = await setup();

      const res = await create(s, { ...base, ...extra });

      expect(res.statusCode).toBe(400);
      expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('permissões', () => {
    it('viewer → 403; editor → 201', async () => {
      const s = await setup();
      const viewer = await makeUser();
      const editor = await makeUser();
      await addMember(s.ws, viewer, 'viewer');
      await addMember(s.ws, editor, 'editor');
      const payload = {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2026-12-10',
      };

      const denied = await post(viewer, s.ws.id, payload);
      const ok = await post(editor, s.ws.id, payload);

      expect(denied.statusCode).toBe(403);
      expect(ok.statusCode).toBe(201);
      expect(ok.json<Tx>().created_by).toBe(editor.id);
    });

    it('sem acesso ao workspace → 404', async () => {
      const s = await setup();
      const stranger = await makeUser();

      const res = await post(stranger, s.ws.id, {
        type: 'expense',
        description: 'Compra',
        amount_cents: 1000,
        occurred_on: '2026-12-10',
      });

      expect(res.statusCode).toBe(404);
    });
  });

  it('depois do POST: aparece na lista, na fatura, nas categorias, no resumo e no saldo da pessoa', async () => {
    const s = await setup();
    const headers = await login(s.ana);
    const ws = s.ws.id;

    const res = await create(s, {
      type: 'expense',
      description: 'Jantar aniversário',
      amount_cents: 24000,
      occurred_on: '2026-12-12',
      account_id: s.inter.id,
      category_id: s.restaurante.id,
      split_rule_id: s.casal.id,
    });
    const id = res.json<Tx>().id;

    const get = (url: string) => app.inject({ method: 'GET', url, headers });

    const list = await get(`/v1/workspaces/${ws}/transactions?cycle_id=${s.dec.id}`);
    expect(list.json<{ items: { id: string }[] }>().items.map((t) => t.id)).toEqual([id]);

    const statements = await get(`/v1/workspaces/${ws}/cycles/${s.dec.id}/statements`);
    const inter = statements
      .json<{ items: { account_id: string; amount_cents: number; transactions_count: number }[] }>()
      .items.find((st) => st.account_id === s.inter.id);
    expect(inter).toMatchObject({ amount_cents: 24000, transactions_count: 1 });

    const totals = await get(`/v1/workspaces/${ws}/cycles/${s.dec.id}/category-totals`);
    expect(
      totals
        .json<{
          items: { category_id: string | null; amount_cents: number; my_amount_cents: number }[];
        }>()
        .items.find((c) => c.category_id === s.restaurante.id),
    ).toMatchObject({ amount_cents: 24000, my_amount_cents: 14400 });

    const summary = await get(`/v1/workspaces/${ws}/cycles/${s.dec.id}/summary`);
    expect(summary.json()).toMatchObject({
      total_expense_cents: 24000,
      pending_expense_cents: 24000,
      pending_income_cents: 9600,
    });

    const { rows } = await asOwner(
      `SELECT balance_cents::int FROM person_cycle_balances WHERE person_id = $1 AND cycle_id = $2`,
      [s.parceira.id, s.dec.id],
    );
    expect(rows).toEqual([{ balance_cents: 9600 }]);
  });
});
