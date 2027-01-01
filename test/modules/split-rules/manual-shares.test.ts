import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, resetDb } from '../../helpers/db.js';
import {
  makeAccount,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeSplitRule,
  makeUser,
} from '../../helpers/factories.js';

interface Share {
  person_id: string;
  person_name: string;
  amount_cents: number;
}
interface Tx {
  description: string;
  amount_cents: number;
  my_amount_cents: number;
  split_rule_id: string | null;
  shares: Share[];
}
interface Template {
  id: string;
  split_rule_id: string | null;
  shares: Share[];
}
interface Plan extends Template {
  installment_amount_cents: number;
  status: {
    my_ratio: number;
    my_installment_cents: number;
    my_outstanding_cents: number;
    responsibility: string;
  };
}
interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string }[] };
}

/** Janeiro aberto e fevereiro planejado; Bia e Caio dividem as contas. */
describe('Divisão manual em parcelamentos e recorrentes (BE-169)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const call = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object) =>
      app.inject({
        method,
        url: `/v1/workspaces/${ws.id}${url}`,
        headers: await login(ana),
        ...(body && { payload: body }),
      });
    const jan = await makeCycle(ws, {
      start_date: '2027-01-01',
      end_date: '2027-01-31',
      status: 'open',
    });
    const feb = await makeCycle(ws, { start_date: '2027-02-01', end_date: '2027-02-28' });
    const bia = await makePerson(ws, { name: 'Bia' });
    const caio = await makePerson(ws, { name: 'Caio' });
    const card = await makeAccount(ws, { name: 'Inter', kind: 'credit_card' });
    const rule = await makeSplitRule(ws, {
      method: 'percent',
      participants: [{ person_id: bia.id, percent: 100 }],
    });

    const txs = async (cycleId: string) =>
      (await call('GET', `/transactions?cycle_id=${cycleId}`)).json<{ items: Tx[] }>().items;
    const only = async (cycleId: string) => {
      const items = await txs(cycleId);
      expect(items).toHaveLength(1);
      return items[0]!;
    };
    const recurring = (body: object = {}) =>
      call('POST', '/recurring-templates', {
        type: 'expense',
        description: 'Internet',
        amount_cents: 20000,
        starts_on_month: '2027-01-01',
        shares: [{ person_id: bia.id, amount_cents: 8000 }],
        ...body,
      });
    const plan = (body: object = {}) =>
      call('POST', '/installment-plans', {
        description: 'Notebook',
        account_id: card.id,
        installments_count: 3,
        installment_amount_cents: 10000,
        first_reference_month: '2027-01-01',
        shares: [{ person_id: bia.id, amount_cents: 4000 }],
        ...body,
      });
    return { ana, ws, call, jan, feb, bia, caio, card, rule, txs, only, recurring, plan };
  };

  const issues = (res: { json: <T>() => T }) =>
    res.json<ErrorBody>().error.details!.map((d) => d.issue);
  const sharesOf = (x: { shares: Share[] }) => x.shares.map((s) => [s.person_name, s.amount_cents]);

  describe('recorrente', () => {
    it('todo ciclo, inclusive um novo, nasce com as partes', async () => {
      const { call, jan, feb, bia, only, recurring } = await setup();

      const res = await recurring();

      expect(res.statusCode).toBe(201);
      expect(res.json<{ template: Template }>().template).toMatchObject({
        split_rule_id: null,
        shares: [{ person_id: bia.id, person_name: 'Bia', amount_cents: 8000 }],
      });
      for (const cycle of [jan, feb]) {
        expect(await only(cycle.id)).toMatchObject({
          my_amount_cents: 12000,
          shares: [{ person_id: bia.id, amount_cents: 8000 }],
        });
      }
      const mar = await call('POST', '/cycles', { reference_month: '2027-03-01' });
      expect(mar.statusCode).toBe(201);
      expect(sharesOf(await only(mar.json<{ cycle: { id: string } }>().cycle.id))).toEqual([
        ['Bia', 8000],
      ]);
    });

    it('PATCH: partes, regra e 100% meu se substituem, e os pendentes acompanham', async () => {
      const { call, jan, bia, caio, rule, only, recurring } = await setup();
      const { id } = (await recurring()).json<{ template: Template }>().template;
      const patch = async (body: object) => {
        const res = await call('PATCH', `/recurring-templates/${id}`, {
          ...body,
          apply_to_pending: true,
        });
        expect(res.statusCode).toBe(200);
        return res.json<{ template: Template }>().template;
      };

      const both = [
        { person_id: caio.id, amount_cents: 5000 },
        { person_id: bia.id, amount_cents: 5000 },
      ];
      expect(sharesOf(await patch({ shares: both }))).toEqual([
        ['Bia', 5000],
        ['Caio', 5000],
      ]);
      expect((await only(jan.id)).my_amount_cents).toBe(10000);

      // Outro campo não mexe na divisão.
      expect(sharesOf(await patch({ description: 'Fibra' }))).toHaveLength(2);
      expect((await only(jan.id)).shares).toHaveLength(2);

      expect(await patch({ split_rule_id: rule.id })).toMatchObject({
        split_rule_id: rule.id,
        shares: [],
      });
      expect((await only(jan.id)).my_amount_cents).toBe(0);

      expect(await patch({ shares: both })).toMatchObject({ split_rule_id: null });
      expect((await only(jan.id)).split_rule_id).toBeNull();

      expect((await patch({ shares: [] })).shares).toEqual([]);
      expect((await only(jan.id)).my_amount_cents).toBe(20000);
    });

    it('valor menor que as partes: 422 e nada muda', async () => {
      const { call, recurring } = await setup();
      const { id } = (await recurring()).json<{ template: Template }>().template;

      const res = await call('PATCH', `/recurring-templates/${id}`, { amount_cents: 7999 });

      expect(res.statusCode).toBe(422);
      expect(issues(res)).toEqual(['shares_exceed_amount']);
      const list = (await call('GET', '/recurring-templates')).json<{
        items: { amount_cents: number }[];
      }>();
      expect(list.items[0]).toMatchObject({
        amount_cents: 20000,
        shares: [{ amount_cents: 8000 }],
      });
    });

    it('receita não se divide, nem ao criar nem ao trocar o tipo', async () => {
      const { call, recurring } = await setup();
      expect(issues(await recurring({ type: 'income' }))).toEqual(['income_cannot_be_split']);

      const { id } = (await recurring()).json<{ template: Template }>().template;
      const toIncome = (body: object) =>
        call('PATCH', `/recurring-templates/${id}`, { type: 'income', ...body });
      expect(issues(await toIncome({}))).toEqual(['income_cannot_be_split']);
      expect((await toIncome({ shares: [] })).statusCode).toBe(200);
    });
  });

  describe('parcelamento', () => {
    it('as partes valem por parcela e entram na minha proporção', async () => {
      const { call, jan, feb, only, plan } = await setup();

      const res = await plan();

      expect(res.statusCode).toBe(201);
      const body = res.json<{ plan: Plan }>().plan;
      expect(sharesOf(body)).toEqual([['Bia', 4000]]);
      expect(body.status).toMatchObject({
        my_ratio: 0.6,
        my_installment_cents: 6000,
        my_outstanding_cents: 12000,
        responsibility: 'shared',
      });
      expect((await only(jan.id)).my_amount_cents).toBe(6000);
      expect((await only(feb.id)).my_amount_cents).toBe(6000);

      const list = (await call('GET', '/installment-plans')).json<{
        totals: { my_outstanding_cents: number };
      }>();
      const accounts = (await call('GET', '/installments/by-account')).json<{
        items: { my_outstanding_cents: number }[];
      }>();
      const projection = (await call('GET', '/installments/projection?months=3')).json<{
        items: { my_cents: number }[];
      }>();
      expect(list.totals.my_outstanding_cents).toBe(12000);
      expect(accounts.items[0]!.my_outstanding_cents).toBe(12000);
      expect(projection.items.map((m) => m.my_cents)).toEqual([6000, 6000, 6000]);
    });

    it('a primeira diferente segue a proporção: tudo de outra pessoa continua tudo dela', async () => {
      const { jan, feb, bia, only, plan } = await setup();

      const res = await plan({
        installment_amount_cents: undefined,
        total_amount_cents: 10000,
        shares: [{ person_id: bia.id, amount_cents: 3333 }],
      });

      expect(res.json<{ plan: Plan }>().plan.status.responsibility).toBe('others');
      expect(await only(jan.id)).toMatchObject({ amount_cents: 3334, my_amount_cents: 0 });
      expect(await only(feb.id)).toMatchObject({ amount_cents: 3333, my_amount_cents: 0 });
    });

    it('primeira bem maior: cada um paga na mesma proporção', async () => {
      const { jan, feb, only, plan } = await setup();

      await plan({ first_installment_amount_cents: 15000 });

      expect(sharesOf(await only(jan.id))).toEqual([['Bia', 6000]]);
      expect(sharesOf(await only(feb.id))).toEqual([['Bia', 4000]]);
    });

    it('PATCH refaz as parcelas abertas; a de ciclo fechado não muda', async () => {
      const { call, jan, feb, bia, rule, only, plan } = await setup();
      const { id } = (await plan()).json<{ plan: Plan }>().plan;
      expect((await call('POST', `/cycles/${jan.id}/close`, {})).statusCode).toBe(200);
      const patch = (body: object) => call('PATCH', `/installment-plans/${id}`, body);

      const changed = await patch({ shares: [{ person_id: bia.id, amount_cents: 2500 }] });
      expect(changed.json()).toMatchObject({ updated: 1, created: 0, deleted: 0 });
      expect(sharesOf(await only(feb.id))).toEqual([['Bia', 2500]]);
      expect(sharesOf(await only(jan.id))).toEqual([['Bia', 4000]]);

      // Reenviar as mesmas não conta como mudança.
      const same = await patch({ shares: [{ person_id: bia.id, amount_cents: 2500 }] });
      expect(same.json()).toMatchObject({ updated: 0 });

      expect((await patch({ split_rule_id: rule.id })).json<{ plan: Plan }>().plan).toMatchObject({
        split_rule_id: rule.id,
        shares: [],
      });
      expect((await only(feb.id)).my_amount_cents).toBe(0);

      await patch({ split_rule_id: null, shares: [] });
      expect((await only(feb.id)).my_amount_cents).toBe(10000);
    });

    it('parcela nova menor que as partes: 422 e nada muda', async () => {
      const { call, feb, only, plan } = await setup();
      const { id } = (await plan()).json<{ plan: Plan }>().plan;

      const res = await call('PATCH', `/installment-plans/${id}`, { total_amount_cents: 9000 });

      expect(res.statusCode).toBe(422);
      expect(issues(res)).toEqual(['shares_exceed_amount']);
      expect(await only(feb.id)).toMatchObject({ amount_cents: 10000, my_amount_cents: 6000 });
    });
  });

  it('as mesmas validações do lançamento, nos dois', async () => {
    const { call, bia, rule, recurring, plan } = await setup();
    const people = (await call('GET', '/people')).json<{
      items: { id: string; is_self: boolean }[];
    }>();
    const self = people.items.find((p) => p.is_self)!;
    for (const create of [recurring, plan]) {
      const share = (person_id: string, amount_cents: number) => ({ person_id, amount_cents });
      expect(issues(await create({ split_rule_id: rule.id }))).toEqual(['split_and_shares']);
      expect(issues(await create({ shares: [share(self.id, 100)] }))).toEqual(['self_in_shares']);
      expect(issues(await create({ shares: [share(bia.id, 20001)] }))).toEqual([
        'shares_exceed_amount',
      ]);
      expect(issues(await create({ shares: [share(bia.id, -100)] }))).toEqual(['share_sign']);
      expect(issues(await create({ shares: [share(rule.id, 100)] }))).toEqual(['not_found']);
      const repeated = await create({ shares: [share(bia.id, 100), share(bia.id, 100)] });
      expect(repeated.statusCode).toBe(400);
    }
  });

  it('RLS: quem não é do espaço não vê as partes', async () => {
    const { ana, recurring, plan } = await setup();
    await recurring();
    await plan();
    const eve = await makeUser();
    for (const table of ['installment_plan_shares', 'recurring_template_shares']) {
      const seenBy = (userId: string) =>
        asAppUser(userId, async (tx) => (await tx.query(`SELECT 1 FROM ${table}`)).rowCount);
      expect(await seenBy(ana.id)).toBe(1);
      expect(await seenBy(eve.id)).toBe(0);
    }
  });
});
