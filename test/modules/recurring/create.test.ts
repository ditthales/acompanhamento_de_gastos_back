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

interface Template {
  id: string;
  type: string;
  description: string;
  amount_cents: number;
  account_id: string | null;
  category_id: string | null;
  counterparty_person_id: string | null;
  split_rule_id: string | null;
  day_of_month: number | null;
  starts_on_month: string;
  ends_on_month: string | null;
  archived_at: string | null;
  is_active_now: boolean;
}

interface Created {
  template: Template;
  generated_transactions: number;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

interface Row {
  id: string;
  cycle_id: string;
  type: string;
  description: string;
  amount_cents: number;
  account_id: string | null;
  category_id: string | null;
  counterparty_person_id: string | null;
  occurred_on: string;
  due_date: string | null;
  settled_at: Date | null;
}

describe('POST {ws}/recurring-templates (BE-091)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /**
   * Ciclos nov-26 (fechado), dez-26 (aberto, 05/12 a 04/01) e jan-27 (planejado). Conta Itaú,
   * cartão Inter, conta arquivada. Categorias Salário (receita), Moradia (despesa) e uma
   * arquivada. Pai (pessoa), regra 60/40 com a Parceira.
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
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const oldAccount = await makeAccount(ws, { name: 'Antiga', archived: true });
    const salario = await makeCategory(ws, { name: 'Salário', code: 'ZSA', scope: 'income' });
    const moradia = await makeCategory(ws, { name: 'Moradia', code: 'ZMO' });
    const oldCategory = await makeCategory(ws, { name: 'Velha', code: 'ZVE', archived: true });
    const pai = await makePerson(ws, { name: 'Pai' });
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
    return {
      ana,
      ws,
      nov,
      dec,
      jan,
      itau,
      inter,
      oldAccount,
      salario,
      moradia,
      oldCategory,
      pai,
      parceira,
      casal,
    };
  };

  const post = async (user: { id: string }, wsId: string, body: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/workspaces/${wsId}/recurring-templates`,
      headers: await login(user),
      payload: body as Record<string, unknown>,
    });

  const generated = async (templateId: string) =>
    (
      await asOwner<Row>(
        `SELECT t.id, t.cycle_id, t.type::text, t.description, t.amount_cents, t.account_id,
                t.category_id, t.counterparty_person_id, t.occurred_on::text, t.due_date::text,
                t.settled_at
           FROM transactions t JOIN cycles c ON c.id = t.cycle_id
          WHERE t.recurring_template_id = $1 ORDER BY c.reference_month`,
        [templateId],
      )
    ).rows;

  it('salário (exemplo da especificação): gera em dez (aberto) e jan (planejado)', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      type: 'income',
      description: 'Salário',
      amount_cents: 900000,
      account_id: s.itau.id,
      category_id: s.salario.id,
      counterparty_person_id: s.pai.id,
      day_of_month: 5,
      starts_on_month: '2026-11-01',
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<Created>();
    expect(res.headers.location).toBe(
      `/v1/workspaces/${s.ws.id}/recurring-templates/${body.template.id}`,
    );
    expect(body).toEqual({
      template: {
        id: expect.any(String) as string,
        type: 'income',
        description: 'Salário',
        amount_cents: 900000,
        account_id: s.itau.id,
        category_id: s.salario.id,
        counterparty_person_id: s.pai.id,
        split_rule_id: null,
        shares: [],
        day_of_month: 5,
        starts_on_month: '2026-11-01',
        ends_on_month: null,
        archived_at: null,
        is_active_now: true,
      },
      generated_transactions: 2,
    });
    // nov-26 (fechado) não recebe.
    expect(await generated(body.template.id)).toEqual([
      expect.objectContaining({
        cycle_id: s.dec.id,
        type: 'income',
        amount_cents: 900000,
        counterparty_person_id: s.pai.id,
        due_date: '2026-12-05',
        occurred_on: '2026-12-05',
        settled_at: null,
      }),
      expect.objectContaining({ cycle_id: s.jan.id, due_date: '2027-01-05' }),
    ]);
  });

  it('apply_to_open_cycles: false → nenhum lançamento', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      type: 'expense',
      description: 'Condomínio',
      amount_cents: 65000,
      starts_on_month: '2026-12-01',
      apply_to_open_cycles: false,
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<Created>();
    expect(body.generated_transactions).toBe(0);
    expect(await generated(body.template.id)).toEqual([]);
  });

  it('começa depois do ciclo planejado → não gera nele; is_active_now false', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      type: 'expense',
      description: 'Seguro',
      amount_cents: 12000,
      starts_on_month: '2027-02-01',
      ends_on_month: '2028-01-01',
    });

    expect(res.json<Created>()).toMatchObject({
      generated_transactions: 0,
      template: { ends_on_month: '2028-01-01', is_active_now: false },
    });
  });

  it('terminou antes do ciclo planejado → só gera no aberto', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      type: 'expense',
      description: 'Curso',
      amount_cents: 30000,
      starts_on_month: '2026-12-01',
      ends_on_month: '2026-12-01',
    });

    const body = res.json<Created>();
    expect(body.generated_transactions).toBe(1);
    expect((await generated(body.template.id)).map((r) => r.cycle_id)).toEqual([s.dec.id]);
  });

  it('assinatura no cartão nasce sem vencimento', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      type: 'expense',
      description: 'Streaming',
      amount_cents: 5590,
      account_id: s.inter.id,
      day_of_month: 15,
      starts_on_month: '2026-12-01',
    });

    const rows = await generated(res.json<Created>().template.id);
    expect(rows[0]).toMatchObject({ due_date: null, occurred_on: '2026-12-05' });
  });

  it('despesa com regra 60/40: o lançamento grava a parte da parceira', async () => {
    const s = await setup();

    const res = await post(s.ana, s.ws.id, {
      type: 'expense',
      description: 'Internet',
      amount_cents: 10000,
      category_id: s.moradia.id,
      split_rule_id: s.casal.id,
      starts_on_month: '2026-12-01',
    });

    expect(res.statusCode).toBe(201);
    const [dec] = await generated(res.json<Created>().template.id);
    const shares = await asOwner<{ person_id: string; amount_cents: number }>(
      'SELECT person_id, amount_cents FROM transaction_shares WHERE transaction_id = $1',
      [dec!.id],
    );
    expect(shares.rows).toEqual([{ person_id: s.parceira.id, amount_cents: 4000 }]);
  });

  it('id do cliente é usado; repetido → 409 DUPLICATE_ID', async () => {
    const s = await setup();
    const id = randomUUID();
    const body = {
      id,
      type: 'expense',
      description: 'Condomínio',
      amount_cents: 65000,
      starts_on_month: '2026-12-01',
    };

    const first = await post(s.ana, s.ws.id, body);
    const again = await post(s.ana, s.ws.id, body);

    expect(first.json<Created>().template.id).toBe(id);
    expect(again.statusCode).toBe(409);
    expect(again.json<ErrorBody>().error.code).toBe('DUPLICATE_ID');
  });

  describe('erros de negócio (422)', () => {
    const base = {
      type: 'expense',
      description: 'Condomínio',
      amount_cents: 65000,
      starts_on_month: '2026-12-01',
    };

    it('receita com regra → income_cannot_be_split', async () => {
      const s = await setup();

      const res = await post(s.ana, s.ws.id, {
        ...base,
        type: 'income',
        split_rule_id: s.casal.id,
      });

      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error.details).toEqual([
        { field: 'split_rule_id', issue: 'income_cannot_be_split' },
      ]);
    });

    it('conta ou categoria arquivadas → archived_reference; categoria de receita → category_scope_mismatch', async () => {
      const s = await setup();

      const account = await post(s.ana, s.ws.id, { ...base, account_id: s.oldAccount.id });
      const category = await post(s.ana, s.ws.id, { ...base, category_id: s.oldCategory.id });
      const scope = await post(s.ana, s.ws.id, { ...base, category_id: s.salario.id });

      expect(account.json<ErrorBody>().error.details).toEqual([
        { field: 'account_id', issue: 'archived_reference' },
      ]);
      expect(category.json<ErrorBody>().error.details).toEqual([
        { field: 'category_id', issue: 'archived_reference' },
      ]);
      expect(scope.json<ErrorBody>().error.details).toEqual([
        { field: 'category_id', issue: 'category_scope_mismatch' },
      ]);
    });

    it('pessoa de outro workspace → 422 INVALID_REFERENCE; nada gravado', async () => {
      const s = await setup();
      const other = await makeRegisteredUser();
      const stranger = await makePerson({ id: other.workspaceId }, { name: 'Alheia' });

      const res = await post(s.ana, s.ws.id, { ...base, counterparty_person_id: stranger.id });

      expect(res.statusCode).toBe(422);
      expect(res.json<ErrorBody>().error).toMatchObject({
        code: 'INVALID_REFERENCE',
        details: [{ field: 'counterparty_person_id', issue: 'not_found' }],
      });
      const { rows } = await asOwner('SELECT 1 FROM recurring_templates WHERE workspace_id = $1', [
        s.ws.id,
      ]);
      expect(rows).toHaveLength(0);
    });
  });

  describe('validação (400)', () => {
    it.each([
      ['fim antes do início', { ends_on_month: '2026-11-01' }, 'ends_on_month'],
      ['início fora do dia 1', { starts_on_month: '2026-12-05' }, 'starts_on_month'],
      ['valor 0', { amount_cents: 0 }, 'amount_cents'],
      ['valor negativo', { amount_cents: -100 }, 'amount_cents'],
      ['dia 32', { day_of_month: 32 }, 'day_of_month'],
      ['tipo inválido', { type: 'transfer' }, 'type'],
      ['descrição vazia', { description: ' ' }, 'description'],
      ['campo desconhecido', { settled: true }, undefined],
    ])('%s', async (_name, patch, field) => {
      const s = await setup();

      const res = await post(s.ana, s.ws.id, {
        type: 'expense',
        description: 'Condomínio',
        amount_cents: 65000,
        starts_on_month: '2026-12-01',
        ...patch,
      });

      expect(res.statusCode).toBe(400);
      if (field) {
        expect(res.json<ErrorBody>().error.details?.map((d) => d.field)).toContain(field);
      }
    });
  });

  describe('permissões', () => {
    const body = {
      type: 'expense',
      description: 'Condomínio',
      amount_cents: 65000,
      starts_on_month: '2026-12-01',
    };

    it('viewer → 403; editor → 201', async () => {
      const s = await setup();
      const viewer = await makeUser();
      const editor = await makeUser();
      await addMember(s.ws, viewer, 'viewer');
      await addMember(s.ws, editor, 'editor');

      expect((await post(viewer, s.ws.id, body)).statusCode).toBe(403);
      expect((await post(editor, s.ws.id, body)).statusCode).toBe(201);
    });

    it('sem acesso ao workspace → 404', async () => {
      const s = await setup();
      const stranger = await makeUser();

      const res = await post(stranger, s.ws.id, body);

      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
    });
  });
});
