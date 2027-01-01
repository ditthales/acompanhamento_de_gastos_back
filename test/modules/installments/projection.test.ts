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
  makeUser,
  makeSplitRule,
} from '../../helpers/factories.js';

interface Month {
  month: string;
  total_cents: number;
  my_cents: number;
  ending_cents: number;
  my_ending_cents: number;
  ending_count: number;
}

interface Body {
  from: string;
  items: Month[];
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

const zero = (month: string): Month => ({
  month,
  total_cents: 0,
  my_cents: 0,
  ending_cents: 0,
  my_ending_cents: 0,
  ending_count: 0,
});

describe('GET {ws}/installments/projection (BE-085)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclo dez-26 aberto; cartão Inter; regras "Casal" (eu 60%) e "100% Mãe". */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    await makeCycle(ws, { start_date: '2026-12-05', end_date: '2027-01-04', status: 'open' });
    const inter = await makeAccount(ws, { name: 'Inter', kind: 'credit_card', closing_day: 3 });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const mae = await makePerson(ws, { name: 'Mãe' });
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
    const soMae = await makeSplitRule(ws, {
      method: 'percent',
      participants: [{ person_id: mae.id, percent: 100 }],
    });
    return { ana, ws, inter, casal, soMae };
  };

  const get = async (user: { id: string }, wsId: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${wsId}/installments/projection${query}`,
      headers: await login(user),
    });

  it('plano 3x começando em dez/26: aparece em dez, jan e fev, termina em fev; mar zerado', async () => {
    const s = await setup();
    await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      installments_count: 3,
      installment_amount_cents: 18990,
      first_reference_month: '2026-12-01',
    });

    const res = await get(s.ana, s.ws.id, '?months=4');

    expect(res.statusCode).toBe(200);
    const paying = { total_cents: 18990, my_cents: 18990 };
    expect(res.json<Body>()).toEqual({
      from: '2026-12-01',
      items: [
        { ...zero('2026-12-01'), ...paying },
        { ...zero('2027-01-01'), ...paying },
        {
          ...zero('2027-02-01'),
          ...paying,
          ending_cents: 18990,
          my_ending_cents: 18990,
          ending_count: 1,
        },
        zero('2027-03-01'),
      ],
    });
  });

  it('dividido 60/40 conta 60% em my_cents (arredondado); "100% Mãe" conta 0', async () => {
    const s = await setup();
    await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      installments_count: 1,
      installment_amount_cents: 28063,
      first_reference_month: '2026-12-01',
      split_rule_id: s.casal.id,
    });
    await makeInstallmentPlan(s.ws, {
      account_id: s.inter.id,
      installments_count: 2,
      installment_amount_cents: 10000,
      first_reference_month: '2026-12-01',
      split_rule_id: s.soMae.id,
    });

    const [dec, jan] = (await get(s.ana, s.ws.id, '?months=2')).json<Body>().items;

    // 28063 × 0,6 = 16837,8 → 16838.
    expect(dec).toEqual({
      month: '2026-12-01',
      total_cents: 38063,
      my_cents: 16838,
      ending_cents: 28063,
      my_ending_cents: 16838,
      ending_count: 1,
    });
    expect(jan).toEqual({
      month: '2027-01-01',
      total_cents: 10000,
      my_cents: 0,
      ending_cents: 10000,
      my_ending_cents: 0,
      ending_count: 1,
    });
  });

  it('sem planos: exatamente months itens zerados, consecutivos e sem repetir; padrão 24', async () => {
    const s = await setup();

    const body = (await get(s.ana, s.ws.id)).json<Body>();

    expect(body.from).toBe('2026-12-01');
    expect(body.items).toHaveLength(24);
    expect(body.items[0]).toEqual(zero('2026-12-01'));
    expect(body.items[23]).toEqual(zero('2028-11-01'));
    expect(new Set(body.items.map((i) => i.month)).size).toBe(24);
    expect(body.items.every((i) => i.total_cents === 0 && i.ending_count === 0)).toBe(true);
  });

  it('vários planos no mesmo mês somam; from escolhe o início', async () => {
    const s = await setup();
    for (const amount of [1000, 2000]) {
      await makeInstallmentPlan(s.ws, {
        account_id: s.inter.id,
        installments_count: 2,
        installment_amount_cents: amount,
        first_reference_month: '2027-05-01',
      });
    }

    const body = (await get(s.ana, s.ws.id, '?from=2027-05-01&months=3')).json<Body>();

    expect(body.from).toBe('2027-05-01');
    expect(body.items.map((i) => [i.month, i.total_cents, i.ending_cents, i.ending_count])).toEqual(
      [
        ['2027-05-01', 3000, 0, 0],
        ['2027-06-01', 3000, 3000, 2],
        ['2027-07-01', 0, 0, 0],
      ],
    );
  });

  it('plano cancelado (BE-084) não entra em nenhum mês', async () => {
    const s = await setup();
    const res = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${s.ws.id}/installment-plans`,
      headers: await login(s.ana),
      payload: {
        description: 'Notebook',
        account_id: s.inter.id,
        installments_count: 3,
        installment_amount_cents: 18990,
        first_reference_month: '2026-12-01',
      },
    });
    const { plan } = res.json<{ plan: { id: string } }>();

    const before = (await get(s.ana, s.ws.id, '?months=3')).json<Body>();
    await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${s.ws.id}/installment-plans/${plan.id}/cancel`,
      headers: await login(s.ana),
    });
    const after = (await get(s.ana, s.ws.id, '?months=3')).json<Body>();

    expect(before.items[0]!.total_cents).toBe(18990);
    expect(after.items).toEqual([zero('2026-12-01'), zero('2027-01-01'), zero('2027-02-01')]);
  });

  it('não soma planos de outro workspace', async () => {
    const s = await setup();
    const other = await makeRegisteredUser();
    const card = await makeAccount({ id: other.workspaceId }, { name: 'Alheio' });
    await makeInstallmentPlan(
      { id: other.workspaceId },
      { account_id: card.id, first_reference_month: '2026-12-01' },
    );

    const body = (await get(s.ana, s.ws.id, '?months=1')).json<Body>();

    expect(body.items).toEqual([zero('2026-12-01')]);
  });

  it.each([
    ['months=0', '?months=0', 'months'],
    ['months=121', '?months=121', 'months'],
    ['months não numérico', '?months=abc', 'months'],
    ['from fora do dia 1', '?from=2026-12-05', 'from'],
  ])('%s → 400', async (_name, query, field) => {
    const s = await setup();

    const res = await get(s.ana, s.ws.id, query);

    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.details?.map((d) => d.field)).toContain(field);
  });

  it('months=120 é aceito', async () => {
    const s = await setup();

    const body = (await get(s.ana, s.ws.id, '?months=120')).json<Body>();

    expect(body.items).toHaveLength(120);
  });

  it('viewer lê; sem acesso ao workspace → 404', async () => {
    const s = await setup();
    const viewer = await makeUser();
    const stranger = await makeUser();
    await addMember(s.ws, viewer, 'viewer');

    expect((await get(viewer, s.ws.id)).statusCode).toBe(200);
    const denied = await get(stranger, s.ws.id);
    expect(denied.statusCode).toBe(404);
    expect(denied.json<ErrorBody>().error.code).toBe('WORKSPACE_NOT_FOUND');
  });
});
