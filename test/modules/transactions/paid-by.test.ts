import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, asOwner, resetDb } from '../../helpers/db.js';
import {
  makeAccount,
  makeCategory,
  makeCycle,
  makePerson,
  makeRecurringTemplate,
  makeRegisteredUser,
  makeSplitRule,
} from '../../helpers/factories.js';

interface Tx {
  id: string;
  paid_by_person_id: string | null;
  my_amount_cents: number;
  is_settled: boolean;
  settled_at: string | null;
  shares: { person_id: string; amount_cents: number }[];
}

interface ErrorBody {
  error: { code: string; details?: { field?: string; issue: string; [k: string]: unknown }[] };
}

interface Summary {
  pending_expense_cents: number;
  projected_balance_cents: number;
  items_count: number;
}

describe('lançamento pago por outra pessoa (BE-111)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  /** Ciclos nov-26 (fechado) e dez-26 (aberto); Parceira, Mãe e uma pessoa arquivada. */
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
    const itau = await makeAccount(ws, { name: 'Itaú' });
    const comida = await makeCategory(ws, { name: 'Restaurante' });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    const mae = await makePerson(ws, { name: 'Mãe' });
    const old = await makePerson(ws, { name: 'Ex-colega', archived: true });
    const me = (
      await asOwner<{ id: string }>('SELECT id FROM people WHERE workspace_id = $1 AND is_self', [
        ws.id,
      ])
    ).rows[0]!;
    return { ana, ws, nov, dec, itau, comida, parceira, mae, old, me };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;

  const call = async (
    s: Setup,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/v1/workspaces/${s.ws.id}${path}`,
      headers: await login(s.ana),
      ...(payload ? { payload } : {}),
    });

  /** Jantar de R$ 400,00 pago pela Parceira, metade de cada um. */
  const dinner = (s: Setup, extra: object = {}) => ({
    type: 'expense',
    description: 'Jantar',
    amount_cents: 40000,
    occurred_on: '2026-12-12',
    category_id: s.comida.id,
    paid_by_person_id: s.parceira.id,
    shares: [{ person_id: s.parceira.id, amount_cents: 20000 }],
    ...extra,
  });

  const create = async (s: Setup, payload: object) => {
    const res = await call(s, 'POST', '/transactions', payload);
    expect(res.statusCode, res.body).toBe(201);
    return res.json<Tx>();
  };

  const balance = async (personId: string) =>
    Number(
      (
        await asOwner<{ n: string }>(
          `SELECT COALESCE(SUM(balance_cents), 0) AS n FROM person_cycle_balances
            WHERE person_id = $1`,
          [personId],
        )
      ).rows[0]!.n,
    );

  const summary = async (s: Setup) =>
    (await call(s, 'GET', `/cycles/${s.dec.id}/summary`)).json<Summary>();

  const expectIssue = (
    res: { statusCode: number; json: <T>() => T },
    issue: string,
    field?: string,
  ) => {
    expect(res.statusCode).toBe(422);
    const { error } = res.json<ErrorBody>();
    expect(error.code).toBe('BUSINESS_RULE');
    expect(error.details).toEqual([expect.objectContaining(field ? { issue, field } : { issue })]);
  };

  it('jantar dividido ao meio: nasce pago, devo a minha parte e ela entra na categoria', async () => {
    const s = await setup();

    const t = await create(s, dinner(s));

    expect(t).toMatchObject({
      paid_by_person_id: s.parceira.id,
      my_amount_cents: 20000,
      is_settled: true,
    });
    expect(await balance(s.parceira.id)).toBe(-20000);
    const totals = (await call(s, 'GET', `/cycles/${s.dec.id}/category-totals`)).json<{
      items: object[];
    }>();
    expect(totals.items).toEqual([
      expect.objectContaining({
        category_id: s.comida.id,
        amount_cents: 40000,
        my_amount_cents: 20000,
      }),
    ]);
  });

  it('abate do que ela já me devia: 500,00 − 200,00 = 300,00', async () => {
    const s = await setup();
    await create(s, {
      type: 'expense',
      description: 'Viagem',
      amount_cents: 100000,
      occurred_on: '2026-12-10',
      shares: [{ person_id: s.parceira.id, amount_cents: 50000 }],
    });

    await create(s, dinner(s));

    expect(await balance(s.parceira.id)).toBe(30000);
    const people = (await call(s, 'GET', `/cycles/${s.dec.id}/people-balances`)).json<{
      items: object[];
    }>();
    expect(people.items).toEqual([
      expect.objectContaining({ owed_cents: 50000, settled_cents: 0, balance_cents: 30000 }),
    ]);
    // O detalhe do extrato soma o mesmo que `owed_cents`: só o que eu paguei.
    const detail = (
      await call(s, 'GET', `/people/${s.parceira.id}/balances?cycle_id=${s.dec.id}`)
    ).json<{ detail: { shares: { description: string }[] } }>();
    expect(detail.detail.shares.map((x) => x.description)).toEqual(['Viagem']);
  });

  it('sem divisão devo tudo; com regra, a minha proporção; estorno diminui a dívida', async () => {
    const s = await setup();
    await create(s, dinner(s, { shares: undefined, amount_cents: 10000 }));
    expect(await balance(s.parceira.id)).toBe(-10000);

    const casal = await makeSplitRule(s.ws, {
      method: 'percent',
      participants: [
        { person_id: s.me.id, percent: 60 },
        { person_id: s.parceira.id, percent: 40 },
      ],
    });
    const t = await create(s, dinner(s, { shares: undefined, split_rule_id: casal.id }));
    expect(t.my_amount_cents).toBe(24000);
    expect(await balance(s.parceira.id)).toBe(-34000);

    await create(s, dinner(s, { shares: undefined, amount_cents: -4000 }));
    expect(await balance(s.parceira.id)).toBe(-30000);
  });

  it('null e o id de "eu" são o mesmo: eu paguei', async () => {
    const s = await setup();
    for (const paid_by_person_id of [null, s.me.id]) {
      const t = await create(s, dinner(s, { paid_by_person_id }));
      expect(t.paid_by_person_id).toBeNull();
    }
    expect(await balance(s.parceira.id)).toBe(40000);
  });

  it('cada regra tem a sua issue, e nada é gravado', async () => {
    const s = await setup();
    const post = (extra: object) => call(s, 'POST', '/transactions', dinner(s, extra));
    const three = await makeSplitRule(s.ws, {
      method: 'equal',
      participants: [{ person_id: s.me.id }, { person_id: s.parceira.id }, { person_id: s.mae.id }],
    });

    expectIssue(
      await post({ type: 'income', category_id: null, shares: undefined }),
      'paid_by_requires_expense',
      'paid_by_person_id',
    );
    expectIssue(await post({ account_id: s.itau.id }), 'paid_by_with_account', 'account_id');
    expectIssue(
      await post({ paid_by_person_id: s.old.id, shares: undefined }),
      'archived_reference',
      'paid_by_person_id',
    );
    expectIssue(
      await post({ shares: [{ person_id: s.mae.id, amount_cents: 100 }] }),
      'third_party_share',
      'shares.0.person_id',
    );
    expectIssue(
      await post({ shares: undefined, split_rule_id: three.id }),
      'third_party_share',
      'split_rule_id',
    );
    expectIssue(await post({ settled: false }), 'paid_by_always_settled', 'settled');

    const { rows } = await asOwner('SELECT 1 FROM transactions');
    expect(rows).toEqual([]);
  });

  it('pessoa de outro workspace: 422 INVALID_REFERENCE', async () => {
    const s = await setup();
    const bia = await makeRegisteredUser();
    const other = await makePerson({ id: bia.workspaceId });

    const res = await call(
      s,
      'POST',
      '/transactions',
      dinner(s, { paid_by_person_id: other.id, shares: undefined }),
    );

    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'INVALID_REFERENCE',
      details: [{ field: 'paid_by_person_id', issue: 'not_found' }],
    });
  });

  it('PATCH liga e desliga quem pagou e refaz o saldo', async () => {
    const s = await setup();
    const t = await create(
      s,
      dinner(s, { paid_by_person_id: null, account_id: s.itau.id, due_date: '2026-12-20' }),
    );
    expect(t.is_settled).toBe(false);
    expect(await balance(s.parceira.id)).toBe(20000);
    const patch = (body: object) => call(s, 'PATCH', `/transactions/${t.id}`, body);

    // A conta continua no lançamento: precisa sair junto.
    expectIssue(await patch({ paid_by_person_id: s.parceira.id }), 'paid_by_with_account');

    const on = await patch({ paid_by_person_id: s.parceira.id, account_id: null });
    expect(on.statusCode).toBe(200);
    expect(on.json<Tx>()).toMatchObject({ paid_by_person_id: s.parceira.id, is_settled: true });
    expect(await balance(s.parceira.id)).toBe(-20000);

    // O estado final é que vale, mesmo sem mandar `paid_by_person_id`.
    expectIssue(await patch({ account_id: s.itau.id }), 'paid_by_with_account');
    expectIssue(await patch({ settled: false }), 'paid_by_always_settled');
    expectIssue(
      await patch({ shares: [{ person_id: s.mae.id, amount_cents: 100 }] }),
      'third_party_share',
    );
    expectIssue(await patch({ paid_by_person_id: s.mae.id }), 'third_party_share');
    expect((await patch({ notes: 'Pix depois' })).json<Tx>().settled_at).toBe(
      on.json<Tx>().settled_at,
    );

    // De volta para mim, com vencimento: pendente.
    const off = await patch({ paid_by_person_id: null });
    expect(off.json<Tx>()).toMatchObject({ paid_by_person_id: null, is_settled: false });
    expect(await balance(s.parceira.id)).toBe(20000);
  });

  it('PATCH: quem pagou foi arquivado depois, e o lançamento segue editável', async () => {
    const s = await setup();
    const t = await create(s, dinner(s));
    await asOwner('UPDATE people SET archived_at = now() WHERE id = $1', [s.parceira.id]);

    const res = await call(s, 'PATCH', `/transactions/${t.id}`, { notes: 'ok', shares: [] });

    expect(res.statusCode).toBe(200);
    expect(res.json<Tx>().my_amount_cents).toBe(40000);
  });

  it('PATCH em lançamento de recorrente: 422 paid_by_with_recurring', async () => {
    const s = await setup();
    const template = await makeRecurringTemplate(s.ws, { starts_on_month: '2026-12-01' });
    const t = await create(s, dinner(s, { paid_by_person_id: null }));
    await asOwner('UPDATE transactions SET recurring_template_id = $2 WHERE id = $1', [
      t.id,
      template.id,
    ]);

    const res = await call(s, 'PATCH', `/transactions/${t.id}`, {
      paid_by_person_id: s.parceira.id,
    });

    expectIssue(res, 'paid_by_with_recurring', 'paid_by_person_id');
  });

  it('não vira item do checklist; o resumo só muda pelo saldo da pessoa', async () => {
    const s = await setup();
    const before = await summary(s);

    const t = await create(s, dinner(s));

    const list = (await call(s, 'GET', `/cycles/${s.dec.id}/checklist`)).json<{
      expenses: { item_kind: string; item_id: string; amount_cents: number }[];
      incomes: unknown[];
    }>();
    expect(list.incomes).toEqual([]);
    expect(list.expenses).toEqual([
      expect.objectContaining({
        item_kind: 'payable',
        item_id: s.parceira.id,
        amount_cents: 20000,
      }),
    ]);
    expect(list.expenses.some((i) => i.item_id === t.id)).toBe(false);
    expect(await summary(s)).toMatchObject({
      pending_expense_cents: before.pending_expense_cents + 20000,
      projected_balance_cents: before.projected_balance_cents - 20000,
      items_count: before.items_count + 1,
    });
  });

  it('desfazer o pagamento: 422; marcar pago de novo: 200 sem mudança', async () => {
    const s = await setup();
    const t = await create(s, dinner(s));

    expectIssue(await call(s, 'DELETE', `/transactions/${t.id}/settle`), 'paid_by_always_settled');
    const again = await call(s, 'POST', `/transactions/${t.id}/settle`, {});
    expect(again.statusCode).toBe(200);
    expect(again.json<Tx>().settled_at).toBe(t.settled_at);
  });

  it('excluir desfaz a dívida; restaurar traz de volta', async () => {
    const s = await setup();
    const t = await create(s, dinner(s));

    expect((await call(s, 'DELETE', `/transactions/${t.id}`)).statusCode).toBe(204);
    expect(await balance(s.parceira.id)).toBe(0);

    const restored = await call(s, 'POST', `/transactions/${t.id}/restore`);
    expect(restored.json<Tx>().paid_by_person_id).toBe(s.parceira.id);
    expect(await balance(s.parceira.id)).toBe(-20000);
  });

  it('filtro person_id traz o que ela pagou, mesmo sem parte dela', async () => {
    const s = await setup();
    const t = await create(s, dinner(s, { shares: undefined }));
    await create(s, dinner(s, { shares: undefined, paid_by_person_id: s.mae.id }));

    const res = await call(s, 'GET', `/transactions?person_id=${s.parceira.id}`);

    const body = res.json<{ items: Tx[]; totals: { count: number } }>();
    expect(body.items.map((i) => i.id)).toEqual([t.id]);
    expect(body.totals.count).toBe(1);
  });

  it('reaplicar regra com um terceiro: 422 com os lançamentos, e nada muda', async () => {
    const s = await setup();
    const rule = await makeSplitRule(s.ws, {
      method: 'equal',
      participants: [{ person_id: s.me.id }, { person_id: s.parceira.id }],
    });
    const t = await create(s, dinner(s, { shares: undefined, split_rule_id: rule.id }));
    const participants = [s.me, s.parceira, s.mae].map((p) => ({ person_id: p.id }));
    const patch = (body: object) => call(s, 'PATCH', `/split-rules/${rule.id}`, body);

    const res = await patch({ participants, reapply_to_open_cycles: true });
    expectIssue(res, 'third_party_share', 'participants');
    expect(res.json<ErrorBody>().error.details![0]!.transaction_ids).toEqual([t.id]);
    expect(await balance(s.parceira.id)).toBe(-20000);

    // Sem reaplicar a regra muda, e o lançamento segue editável; só recalcular as partes não dá.
    expect((await patch({ participants })).statusCode).toBe(200);
    const edit = (body: object) => call(s, 'PATCH', `/transactions/${t.id}`, body);
    expect((await edit({ notes: 'ok' })).statusCode).toBe(200);
    expectIssue(await edit({ amount_cents: 50000 }), 'third_party_share', 'split_rule_id');
  });

  it('ciclo fechado: 409 CYCLE_CLOSED', async () => {
    const s = await setup();
    const res = await call(
      s,
      'POST',
      '/transactions',
      dinner(s, { cycle_id: s.nov.id, occurred_on: '2026-11-20' }),
    );
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('CYCLE_CLOSED');
  });

  it('o banco recusa conta com paid_by_person_id e pessoa de outro workspace', async () => {
    const s = await setup();
    const t = await create(s, dinner(s));
    const bia = await makeRegisteredUser();
    const other = await makePerson({ id: bia.workspaceId });

    await expect(
      asOwner('UPDATE transactions SET account_id = $2 WHERE id = $1', [t.id, s.itau.id]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'transactions_paid_by_other' });
    await expect(
      asOwner('UPDATE transactions SET paid_by_person_id = $2 WHERE id = $1', [t.id, other.id]),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('RLS: a dívida só aparece para quem é do workspace', async () => {
    const s = await setup();
    await create(s, dinner(s));
    const bia = await makeRegisteredUser();
    const sql = 'SELECT i_owe_cents::int AS n FROM person_cycle_balances';

    await asAppUser(s.ana.id, async (c) => {
      expect((await c.query(sql)).rows).toEqual([{ n: 20000 }]);
    });
    await asAppUser(bia.id, async (c) => {
      expect((await c.query(sql)).rows).toEqual([]);
    });
  });
});
