import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
  makeUser,
} from '../../helpers/factories.js';

interface Plan {
  id: string;
  description: string;
  account_id: string;
  account_name: string;
  installment_amount_cents: number;
  last_reference_month: string;
  status: {
    reference_month: string;
    state: string;
    current_number: number | null;
    remaining: number;
    outstanding_cents: number;
    my_ratio: number;
    my_installment_cents: number;
    my_outstanding_cents: number;
    responsibility: string;
  };
}

interface List {
  reference_month: string;
  items: Plan[];
  totals: Record<string, unknown>;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

describe('GET {ws}/installment-plans (BE-080)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclo dez-26 aberto; cartão Inter, loja Magalu; regras "Casal" (60/40) e "100% Mãe". */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const magalu = await makeAccount(ws, { name: 'Magalu', kind: 'other' });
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
    const soMae = await makeSplitRule(ws, {
      name: '100% Mãe',
      method: 'percent',
      participants: [{ person_id: mae.id, percent: 100 }],
    });
    return { ana, ws, inter, magalu, casal, soMae };
  };

  const get = async (user: { id: string }, wsId: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${wsId}/installment-plans${query}`,
      headers: await login(user),
    });

  it('plano 10x com a 1ª em jul/26: em dez/26 (ciclo aberto) está na 6ª, faltam 4', async () => {
    const s = await setup();
    const plan = await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      first_reference_month: '2026-07-01',
      purchase_date: '2026-07-02',
    });

    const res = await get(s.ana, s.ws.id);

    expect(res.statusCode).toBe(200);
    const body = res.json<List>();
    expect(body.reference_month).toBe('2026-12-01');
    expect(body.items).toEqual([
      {
        id: plan.id,
        description: 'Notebook',
        account_id: s.inter.id,
        account_name: 'Inter',
        type: 'expense',
        counterparty_person_id: null,
        counterparty_person_name: null,
        due_day: null,
        category_id: null,
        split_rule_id: null,
        shares: [],
        installment_amount_cents: 28063,
        first_installment_amount_cents: null,
        installments_count: 10,
        first_reference_month: '2026-07-01',
        last_reference_month: '2027-04-01',
        total_amount_cents: null,
        purchase_date: '2026-07-02',
        cancelled_at: null,
        status: {
          reference_month: '2026-12-01',
          state: 'active',
          current_number: 6,
          remaining: 4,
          outstanding_cents: 112252,
          my_ratio: 1,
          my_installment_cents: 28063,
          my_outstanding_cents: 112252,
          responsibility: 'mine',
        },
      },
    ]);
  });

  it('filtro state: terminado some no padrão e aparece com finished; all traz todos, em ordem', async () => {
    const s = await setup();
    const active = await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      description: 'Notebook',
      first_reference_month: '2026-07-01',
    });
    const finished = await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      description: 'Celular',
      installments_count: 3,
      first_reference_month: '2026-01-01',
    });
    const notStarted = await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      description: 'Viagem',
      installments_count: 2,
      first_reference_month: '2027-03-01',
    });
    const cancelled = await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      description: 'Curso',
      first_reference_month: '2026-10-01',
      cancelled: true,
    });

    const ids = async (query: string) =>
      (await get(s.ana, s.ws.id, query)).json<List>().items.map((p) => p.id);

    expect(await ids('')).toEqual([active.id]);
    expect(await ids('?state=finished')).toEqual([finished.id]);
    expect(await ids('?state=not_started')).toEqual([notStarted.id]);
    expect(await ids('?state=cancelled')).toEqual([cancelled.id]);
    // Pelo mês da última parcela (mar/26, abr/27, abr/27, jul/27); empate pela descrição.
    expect(await ids('?state=all')).toEqual([finished.id, active.id, notStarted.id, cancelled.id]);

    const items = (await get(s.ana, s.ws.id, '?state=all')).json<List>().items;
    expect(items.find((p) => p.id === finished.id)!.status).toMatchObject({
      state: 'finished',
      current_number: null,
      remaining: 0,
      outstanding_cents: 0,
    });
    expect(items.find((p) => p.id === notStarted.id)!.status).toMatchObject({
      state: 'not_started',
      remaining: 2,
      outstanding_cents: 56126,
    });
  });

  it('month escolhe a "foto": o mesmo plano em mar/26 ainda não começou', async () => {
    const s = await setup();
    await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      first_reference_month: '2026-07-01',
    });

    const body = (await get(s.ana, s.ws.id, '?month=2026-03-01&state=all')).json<List>();

    expect(body.reference_month).toBe('2026-03-01');
    expect(body.items[0]!.status).toMatchObject({
      reference_month: '2026-03-01',
      state: 'not_started',
    });
  });

  it('account_id filtra por "local", nos itens e nos totais', async () => {
    const s = await setup();
    await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      first_reference_month: '2026-07-01',
    });
    const loja = await makeInstallmentPlan(s.ws, {
      account_id: s.magalu.id,
      description: 'Geladeira',
      installment_amount_cents: 10000,
      first_reference_month: '2026-12-01',
    });

    const body = (await get(s.ana, s.ws.id, `?account_id=${s.magalu.id}`)).json<List>();

    expect(body.items.map((p) => p.id)).toEqual([loja.id]);
    expect(body.totals).toMatchObject({ monthly_cents: 10000, outstanding_cents: 90000 });
  });

  it('totais por responsável (meu, 60/40, 100% Mãe), só dos ativos no mês, qualquer que seja o state', async () => {
    const s = await setup();
    // Meu: 6/10 em dez → 28063 por mês, faltam 4.
    await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      first_reference_month: '2026-07-01',
    });
    // Dividido 60/40: 1/5 em dez → 50000 por mês, faltam 4.
    await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      description: 'Sofá',
      split_rule_id: s.casal.id,
      installments_count: 5,
      installment_amount_cents: 50000,
      first_reference_month: '2026-12-01',
    });
    // 100% Mãe: 2/3 em dez → 10000 por mês, falta 1.
    await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      description: 'Plano de saúde',
      split_rule_id: s.soMae.id,
      installments_count: 3,
      installment_amount_cents: 10000,
      first_reference_month: '2026-11-01',
    });
    // Fora dos totais: terminado, ainda não começou e cancelado.
    await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      description: 'Celular',
      installments_count: 2,
      first_reference_month: '2026-01-01',
    });
    await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      description: 'Viagem',
      first_reference_month: '2027-02-01',
    });
    await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      description: 'Curso',
      first_reference_month: '2026-10-01',
      cancelled: true,
    });

    const expected = {
      monthly_cents: 88063,
      my_monthly_cents: 28063 + 30000,
      outstanding_cents: 112252 + 200000 + 10000,
      my_outstanding_cents: 112252 + 120000,
      by_responsibility: {
        mine: { monthly_cents: 28063, outstanding_cents: 112252 },
        shared: { monthly_cents: 50000, my_monthly_cents: 30000, outstanding_cents: 200000 },
        others: { monthly_cents: 10000, outstanding_cents: 10000 },
      },
    };
    for (const query of ['', '?state=all', '?state=finished', '?state=cancelled']) {
      expect((await get(s.ana, s.ws.id, query)).json<List>().totals).toEqual(expected);
    }

    const items = (await get(s.ana, s.ws.id)).json<List>().items;
    expect(items.find((p) => p.description === 'Sofá')!.status).toMatchObject({
      my_ratio: 0.6,
      my_installment_cents: 30000,
      responsibility: 'shared',
    });
    expect(items.find((p) => p.description === 'Plano de saúde')!.status).toMatchObject({
      my_ratio: 0,
      my_installment_cents: 0,
      responsibility: 'others',
    });
  });

  it('a situação calculada bate com installment_status() para 20 planos ativos aleatórios', async () => {
    const s = await setup();
    const rules = [null, s.casal.id, s.soMae.id];
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let i = 0; i < 20; i++) {
      const count = 1 + rand(48);
      const current = 1 + rand(count); // ativo em dez/26: 1 ≤ atual ≤ total
      const first = new Date(Date.UTC(2026, 11 - (current - 1), 1)).toISOString().slice(0, 10);
      await makeInstallmentPlan(s.ws, {
        account_id: s.inter.id,
        description: `Plano ${i}`,
        installments_count: count,
        installment_amount_cents: 1 + rand(500000),
        first_reference_month: first,
        split_rule_id: rules[rand(3)] ?? null,
      });
    }

    const items = (await get(s.ana, s.ws.id, '?month=2026-12-01')).json<List>().items;
    const { rows } = await asOwner<{
      plan_id: string;
      current_number: number;
      remaining: number;
      outstanding_cents: string;
      my_ratio: string;
    }>('SELECT * FROM installment_status($1, $2)', [s.ws.id, '2026-12-01']);

    expect(items).toHaveLength(20);
    expect(rows).toHaveLength(20);
    for (const row of rows) {
      const plan = items.find((p) => p.id === row.plan_id)!;
      expect(plan.status).toMatchObject({
        state: 'active',
        current_number: row.current_number,
        remaining: row.remaining,
        outstanding_cents: Number(row.outstanding_cents),
        my_ratio: Number(row.my_ratio),
      });
    }
  });

  it('sem planos: lista vazia e totais zerados', async () => {
    const s = await setup();

    const body = (await get(s.ana, s.ws.id)).json<List>();

    expect(body.items).toEqual([]);
    expect(body.totals).toMatchObject({ monthly_cents: 0, outstanding_cents: 0 });
  });

  it.each([
    ['state inválido', '?state=paid', 'state'],
    ['month fora do dia 1', '?month=2026-12-05', 'month'],
    ['account_id inválido', '?account_id=abc', 'account_id'],
  ])('%s → 400', async (_name, query, field) => {
    const s = await setup();

    const res = await get(s.ana, s.ws.id, query);

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.details?.map((d) => d.field)).toContain(field);
  });

  describe('permissões', () => {
    it('viewer lê', async () => {
      const s = await setup();
      const viewer = await makeUser();
      await addMember(s.ws, viewer, 'viewer');

      expect((await get(viewer, s.ws.id)).statusCode).toBe(200);
    });

    it('sem acesso ao workspace → 404', async () => {
      const s = await setup();
      const stranger = await makeUser();

      const res = await get(stranger, s.ws.id);

      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
    });

    it('não mostra planos de outro workspace', async () => {
      const s = await setup();
      const other = await makeRegisteredUser();
      const card = await makeAccount({ id: other.workspaceId }, { name: 'Alheio' });
      await makeInstallmentPlan(
        { id: other.workspaceId },
        { account_id: card.id, first_reference_month: '2026-12-01' },
      );

      expect((await get(s.ana, s.ws.id, '?state=all')).json<List>().items).toEqual([]);
    });
  });
});
