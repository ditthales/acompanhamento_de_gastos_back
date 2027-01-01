import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
} from '../../helpers/factories.js';

interface Tx {
  id: string;
  description: string;
  amount_cents: number;
  custom_amount: boolean;
  split_rule_id: string | null;
  shares: { person_name: string; amount_cents: number }[];
  my_amount_cents: number;
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

/** Luz de R$ 200,00 todo mês, em dois ciclos: dezembro (aberto) e janeiro (planejado). */
describe('Valor de um recorrente ajustado no ciclo (BE-173)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const setup = async (template: object = {}) => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
      app.inject({
        method,
        url: `/v1/workspaces/${ws.id}${url}`,
        headers: await login(ana),
        ...(payload && { payload }),
      });
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const jan = await makeCycle(ws, { start_date: '2027-01-05', end_date: '2027-02-04' });
    const lais = await makePerson(ws, { name: 'Laís' });
    const me = (
      await asOwner<{ id: string }>('SELECT id FROM people WHERE workspace_id = $1 AND is_self', [
        ws.id,
      ])
    ).rows[0]!;
    const half = await makeSplitRule(ws, {
      method: 'percent',
      participants: [
        { person_id: me.id, percent: 50 },
        { person_id: lais.id, percent: 50 },
      ],
    });
    const created = await call('POST', '/recurring-templates', {
      type: 'expense',
      description: 'Luz',
      amount_cents: 20000,
      day_of_month: 10,
      starts_on_month: '2026-12-01',
      ...template,
    });
    expect(created.statusCode).toBe(201);
    const { id: luz } = created.json<{ template: { id: string } }>().template;

    const find = async (cycleId: string) =>
      (await call('GET', `/transactions?cycle_id=${cycleId}`))
        .json<{ items: Tx[] }>()
        .items.find((t) => t.description.startsWith('Luz'))!;
    const patch = async (body: object, cycleId = dec.id) =>
      call('PATCH', `/transactions/${(await find(cycleId)).id}`, body);
    const patchTemplate = async (body: object) => {
      const res = await call('PATCH', `/recurring-templates/${luz}`, body);
      expect(res.statusCode).toBe(200);
    };
    const checklist = async (cycleId: string) =>
      (await call('GET', `/cycles/${cycleId}/checklist`))
        .json<{ expenses: { label: string }[] }>()
        .expenses.find((i) => i.label === 'Luz');
    return { call, dec, jan, lais, half, luz, find, patch, patchTemplate, checklist };
  };

  it('muda o valor só neste ciclo, e o checklist diz que foi ajustado', async () => {
    const { call, dec, jan, luz, find, patch, checklist } = await setup();
    expect(await checklist(dec.id)).toMatchObject({
      recurring_template_id: luz,
      custom_amount: false,
    });

    const res = await patch({ amount_cents: 23742 });

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>()).toMatchObject({ amount_cents: 23742, custom_amount: true });
    expect(await checklist(dec.id)).toMatchObject({ amount_cents: 23742, custom_amount: true });
    expect(await find(jan.id)).toMatchObject({ amount_cents: 20000, custom_amount: false });
    const { items } = (await call('GET', '/recurring-templates')).json<{
      items: { amount_cents: number }[];
    }>();
    expect(items).toMatchObject([{ amount_cents: 20000 }]);
  });

  it('reenviar o mesmo valor, ou mudar só outro campo, não liga o ajuste', async () => {
    const { lais, patch } = await setup();
    expect((await patch({ amount_cents: 20000, notes: 'Dezembro' })).json<Tx>()).toMatchObject({
      custom_amount: false,
    });
    expect((await patch({ shares: [] })).json<Tx>()).toMatchObject({ custom_amount: false });

    const res = await patch({ shares: [{ person_id: lais.id, amount_cents: 5000 }] });

    expect(res.json<Tx>()).toMatchObject({ custom_amount: true, my_amount_cents: 15000 });
  });

  it('o reajuste do recorrente mantém o ajustado e atualiza os outros', async () => {
    const { dec, jan, half, find, patch, patchTemplate } = await setup();
    await patch({ amount_cents: 23742 });

    await patchTemplate({
      description: 'Luz e água',
      amount_cents: 21000,
      split_rule_id: half.id,
      apply_to_pending: true,
    });

    expect(await find(dec.id)).toMatchObject({
      description: 'Luz e água',
      amount_cents: 23742,
      split_rule_id: null,
      shares: [],
      custom_amount: true,
    });
    expect(await find(jan.id)).toMatchObject({
      amount_cents: 21000,
      my_amount_cents: 10500,
      custom_amount: false,
    });
  });

  it('trocar o tipo do recorrente desfaz o ajuste', async () => {
    const { dec, find, patch, patchTemplate } = await setup();
    await patch({ amount_cents: 23742 });

    await patchTemplate({ type: 'income', apply_to_pending: true });

    expect(await find(dec.id)).toMatchObject({ amount_cents: 20000, custom_amount: false });
  });

  it('voltar ao automático usa o valor e a divisão atuais, mesmo com a regra arquivada', async () => {
    const { dec, half, find, patch, patchTemplate } = await setup();
    await patch({ amount_cents: 23742 });
    await patchTemplate({ amount_cents: 21000, split_rule_id: half.id });
    await asOwner('UPDATE split_rules SET archived_at = now() WHERE id = $1', [half.id]);

    const res = await patch({ custom_amount: false });

    expect(res.statusCode).toBe(200);
    expect(await find(dec.id)).toMatchObject({
      amount_cents: 21000,
      split_rule_id: half.id,
      shares: [{ person_name: 'Laís', amount_cents: 10500 }],
      custom_amount: false,
    });
  });

  it('voltar ao automático devolve a divisão manual do cadastro', async () => {
    const { lais, half, patch, patchTemplate } = await setup();
    await patchTemplate({
      shares: [{ person_id: lais.id, amount_cents: 8000 }],
      apply_to_pending: true,
    });
    expect((await patch({ split_rule_id: half.id })).json<Tx>()).toMatchObject({
      my_amount_cents: 10000,
      custom_amount: true,
    });

    expect((await patch({ custom_amount: false })).json<Tx>()).toMatchObject({
      split_rule_id: null,
      shares: [{ person_name: 'Laís', amount_cents: 8000 }],
      my_amount_cents: 12000,
      custom_amount: false,
    });
  });

  it('valor menor que as partes manuais: 422, e nada muda', async () => {
    const { dec, lais, find, patch, patchTemplate } = await setup();
    await patchTemplate({
      shares: [{ person_id: lais.id, amount_cents: 8000 }],
      apply_to_pending: true,
    });

    const res = await patch({ amount_cents: 5000 });

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error.details).toMatchObject([{ issue: 'shares_exceed_amount' }]);
    expect(await find(dec.id)).toMatchObject({ amount_cents: 20000, custom_amount: false });
  });

  it('custom_amount com valor ou divisão, ou true: 400', async () => {
    const { patch } = await setup();
    for (const body of [
      { custom_amount: false, amount_cents: 100 },
      { custom_amount: false, shares: [] },
      { custom_amount: false, split_rule_id: null },
      { custom_amount: true },
    ]) {
      expect((await patch(body)).statusCode).toBe(400);
    }
  });

  it('lançamento que não é de recorrente nunca fica ajustado', async () => {
    const { call, dec } = await setup();
    const { id } = (
      await call('POST', '/transactions', {
        type: 'expense',
        description: 'Mercado',
        amount_cents: 1000,
        occurred_on: '2026-12-10',
        cycle_id: dec.id,
      })
    ).json<Tx>();

    for (const body of [{ amount_cents: 2000 }, { custom_amount: false }]) {
      const res = await call('PATCH', `/transactions/${id}`, body);
      expect(res.json<Tx>()).toMatchObject({ amount_cents: 2000, custom_amount: false });
    }
  });

  it('ciclo fechado: 409 CYCLE_CLOSED', async () => {
    const { dec, find, call } = await setup();
    const { id } = await find(dec.id);
    await asOwnerUnguarded("UPDATE cycles SET status = 'closed' WHERE id = $1", [dec.id]);

    const res = await call('PATCH', `/transactions/${id}`, { amount_cents: 23742 });

    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
  });
});
