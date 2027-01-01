import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCategory,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRegisteredUser,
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
  is_settled: boolean;
  shares: { person_id: string; person_name: string; amount_cents: number }[];
  my_amount_cents: number;
  installment_plan_id: string | null;
  installment_number: number | null;
  installments_count: number | null;
  [k: string]: unknown;
}

interface Totals {
  count: number;
  expense_cents: number;
  income_cents: number;
  my_expense_cents: number;
  my_income_cents: number;
}

/** Totais esperados: só estes cinco campos (BE-135). */
const totals = (count: number, expense: number, income = 0, myExpense = expense): Totals => ({
  count,
  expense_cents: expense,
  income_cents: income,
  my_expense_cents: myExpense,
  my_income_cents: income,
});

interface List {
  items: Tx[];
  next_cursor: string | null;
  totals: Totals & { by_account: (Totals & { account_id: string | null })[] };
}

describe('GET {ws}/transactions (BE-070)', () => {
  let app: App;

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const get = async (user: { id: string }, workspaceId: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/transactions${query}`,
      headers: await login(user),
    });

  type NewTx = {
    cycle_id: string;
    type?: 'expense' | 'income';
    account_id?: string | null;
    category_id?: string | null;
    description?: string;
    amount_cents?: number;
    occurred_on?: string;
    created_at?: string;
    settled?: boolean;
    deleted?: boolean;
    installment_plan_id?: string | null;
    installment_number?: number | null;
  };

  const insertTx = async (ws: { id: string }, t: NewTx) =>
    (
      await asOwnerUnguarded<{ id: string }>(
        `INSERT INTO transactions (workspace_id, cycle_id, type, account_id, category_id,
                                   description, amount_cents, occurred_on, created_at, settled_at,
                                   deleted_at, installment_plan_id, installment_number)
         VALUES ($1, $2, $3::entry_type, $4, $5, $6, $7, $8, COALESCE($9::timestamptz, now()),
                 CASE WHEN $10 THEN now() END, CASE WHEN $11 THEN now() END, $12, $13)
         RETURNING id`,
        [
          ws.id,
          t.cycle_id,
          t.type ?? 'expense',
          t.account_id ?? null,
          t.category_id ?? null,
          t.description ?? 'Compra',
          t.amount_cents ?? 1000,
          t.occurred_on ?? '2026-12-10',
          t.created_at ?? null,
          t.settled ?? false,
          t.deleted ?? false,
          t.installment_plan_id ?? null,
          t.installment_number ?? null,
        ],
      )
    ).rows[0]!.id;

  /**
   * dez-26 (aberto) e nov-26 (fechado). Cartões Inter (fatura de dez paga) e Nubank, conta Itaú.
   * Transporte > Gasolina/Uber, Mercado. Parceira. Lançamentos:
   * - Jantar: Inter, 240,00 em 12/12, Parceira 96,00, sem categoria.
   * - Posto: Nubank, Gasolina, 200,00 em 11/12.
   * - Uber: Nubank, Uber, 30,00 em 10/12.
   * - Café da manhã: Itaú, Mercado, 25,00 em 09/12, pago.
   * - Salário: receita no Itaú, 9.000,00 em 05/12, não recebido.
   * - Notebook 3/10: parcela no Nubank, 280,63 em 06/12.
   * - Avulso: sem conta, 50% off, 12,00 em 08/12.
   * - Excluído: Inter, 999,99 (nunca aparece).
   * - Mercado nov: Itaú, 100,00 em 20/11 (outro ciclo).
   */
  const setup = async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    const nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
    });
    const inter = await makeAccount(ws, {
      name: 'Inter',
      kind: 'credit_card',
      closing_day: 3,
      sort_order: 1,
    });
    const nubank = await makeAccount(ws, {
      name: 'Nubank',
      kind: 'credit_card',
      closing_day: 3,
      sort_order: 2,
    });
    const itau = await makeAccount(ws, { name: 'Itaú', kind: 'checking', sort_order: 3 });
    const transporte = await makeCategory(ws, { name: 'Transporte' });
    const gasolina = await makeCategory(ws, { name: 'Gasolina', parent_id: transporte.id });
    const uber = await makeCategory(ws, { name: 'Uber', parent_id: transporte.id });
    const mercado = await makeCategory(ws, { name: 'Mercado' });
    const parceira = await makePerson(ws, { name: 'Parceira' });
    await asOwnerUnguarded(
      `INSERT INTO account_statements (workspace_id, account_id, cycle_id, closing_date, due_date,
                                       settled_at)
       VALUES ($1, $2, $4, '2027-01-03', '2027-01-10', now()),
              ($1, $3, $4, '2027-01-03', '2027-01-10', NULL)`,
      [ws.id, inter.id, nubank.id, dec.id],
    );
    const plan = await makeInstallmentPlan(ws, {
      account_id: nubank.id,
      first_reference_month: '2026-10-01',
      installments_count: 10,
      installment_amount_cents: 28063,
    });

    const ids = {
      jantar: await insertTx(ws, {
        cycle_id: dec.id,
        account_id: inter.id,
        description: 'Jantar',
        amount_cents: 24000,
        occurred_on: '2026-12-12',
      }),
      posto: await insertTx(ws, {
        cycle_id: dec.id,
        account_id: nubank.id,
        category_id: gasolina.id,
        description: 'Posto',
        amount_cents: 20000,
        occurred_on: '2026-12-11',
      }),
      uber: await insertTx(ws, {
        cycle_id: dec.id,
        account_id: nubank.id,
        category_id: uber.id,
        description: 'Uber',
        amount_cents: 3000,
        occurred_on: '2026-12-10',
      }),
      cafe: await insertTx(ws, {
        cycle_id: dec.id,
        account_id: itau.id,
        category_id: mercado.id,
        description: 'Café da manhã',
        amount_cents: 2500,
        occurred_on: '2026-12-09',
        settled: true,
      }),
      salario: await insertTx(ws, {
        cycle_id: dec.id,
        type: 'income',
        account_id: itau.id,
        description: 'Salário',
        amount_cents: 900000,
        occurred_on: '2026-12-05',
      }),
      notebook: await insertTx(ws, {
        cycle_id: dec.id,
        account_id: nubank.id,
        description: 'Notebook',
        amount_cents: 28063,
        occurred_on: '2026-12-06',
        installment_plan_id: plan.id,
        installment_number: 3,
      }),
      avulso: await insertTx(ws, {
        cycle_id: dec.id,
        description: 'Avulso 50% off',
        amount_cents: 1200,
        occurred_on: '2026-12-08',
      }),
      excluido: await insertTx(ws, {
        cycle_id: dec.id,
        account_id: inter.id,
        description: 'Excluído',
        amount_cents: 99999,
        occurred_on: '2026-12-13',
        deleted: true,
      }),
      mercadoNov: await insertTx(ws, {
        cycle_id: nov.id,
        account_id: itau.id,
        category_id: mercado.id,
        description: 'Mercado nov',
        amount_cents: 10000,
        occurred_on: '2026-11-20',
      }),
    };
    await asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, 9600)`,
      [ws.id, ids.jantar, parceira.id],
    );
    return {
      ana,
      ws,
      dec,
      nov,
      inter,
      nubank,
      itau,
      transporte,
      gasolina,
      uber,
      mercado,
      parceira,
      plan,
      ids,
    };
  };

  type Setup = Awaited<ReturnType<typeof setup>>;

  const descriptions = async (s: Setup, query: string) => {
    const res = await get(s.ana, s.ana.workspaceId, query);
    expect(res.statusCode, query).toBe(200);
    return res.json<List>().items.map((t) => t.description);
  };

  it('sem filtro: todos os não excluídos, do mais novo para o mais antigo, com o objeto completo', async () => {
    const s = await setup();

    const res = await get(s.ana, s.ana.workspaceId);

    expect(res.statusCode).toBe(200);
    const body = res.json<List>();
    expect(body.items.map((t) => t.description)).toEqual([
      'Jantar',
      'Posto',
      'Uber',
      'Café da manhã',
      'Avulso 50% off',
      'Notebook',
      'Salário',
      'Mercado nov',
    ]);
    expect(body.next_cursor).toBeNull();
    expect(body.items[0]).toMatchObject({
      id: s.ids.jantar,
      cycle_id: s.dec.id,
      type: 'expense',
      account_id: s.inter.id,
      category_id: null,
      amount_cents: 24000,
      occurred_on: '2026-12-12',
      due_date: null,
      settled_at: null,
      is_settled: true,
      shares: [{ person_id: s.parceira.id, person_name: 'Parceira', amount_cents: 9600 }],
      my_amount_cents: 14400,
      installment_plan_id: null,
      installments_count: null,
      notes: null,
    });
    expect(body.items.find((t) => t.description === 'Notebook')).toMatchObject({
      installment_plan_id: s.plan.id,
      installment_number: 3,
      installments_count: 10,
      is_settled: false,
    });
  });

  it('is_settled: cartão segue a fatura; outras contas, settled_at', async () => {
    const s = await setup();

    const items = (await get(s.ana, s.ana.workspaceId)).json<List>().items;
    const settled = Object.fromEntries(items.map((t) => [t.description, t.is_settled]));

    expect(settled).toMatchObject({
      Jantar: true, // fatura Inter paga
      Posto: false, // fatura Nubank aberta
      'Café da manhã': true, // débito com settled_at
      Salário: false,
      'Avulso 50% off': false,
    });
  });

  describe('cada filtro isolado', () => {
    it('cycle_id', async () => {
      const s = await setup();
      expect(await descriptions(s, `?cycle_id=${s.nov.id}`)).toEqual(['Mercado nov']);
    });

    it('account_id: um, vários e none', async () => {
      const s = await setup();
      expect(await descriptions(s, `?account_id=${s.inter.id}`)).toEqual(['Jantar']);
      expect(await descriptions(s, `?account_id=${s.inter.id}&account_id=${s.itau.id}`)).toEqual([
        'Jantar',
        'Café da manhã',
        'Salário',
        'Mercado nov',
      ]);
      expect(await descriptions(s, `?account_id=none`)).toEqual(['Avulso 50% off']);
      expect(await descriptions(s, `?account_id=none&account_id=${s.inter.id}`)).toEqual([
        'Jantar',
        'Avulso 50% off',
      ]);
    });

    it('category_id: categoria-pai traz as filhas; none = sem categoria', async () => {
      const s = await setup();
      expect(await descriptions(s, `?category_id=${s.transporte.id}`)).toEqual(['Posto', 'Uber']);
      expect(await descriptions(s, `?category_id=${s.uber.id}`)).toEqual(['Uber']);
      expect(await descriptions(s, `?category_id=none&category_id=${s.mercado.id}`)).toEqual([
        'Jantar',
        'Café da manhã',
        'Avulso 50% off',
        'Notebook',
        'Salário',
        'Mercado nov',
      ]);
    });

    it('type', async () => {
      const s = await setup();
      expect(await descriptions(s, '?type=income')).toEqual(['Salário']);
    });

    it('person_id', async () => {
      const s = await setup();
      expect(await descriptions(s, `?person_id=${s.parceira.id}`)).toEqual(['Jantar']);
    });

    it('installments=only e exclude', async () => {
      const s = await setup();
      expect(await descriptions(s, '?installments=only')).toEqual(['Notebook']);
      expect(await descriptions(s, '?installments=exclude')).not.toContain('Notebook');
    });

    it('pending_only', async () => {
      const s = await setup();
      expect(await descriptions(s, `?pending_only=true&cycle_id=${s.dec.id}`)).toEqual([
        'Posto',
        'Uber',
        'Avulso 50% off',
        'Notebook',
        'Salário',
      ]);
    });

    it('q: ignora maiúsculas e acentos; % é literal', async () => {
      const s = await setup();
      expect(await descriptions(s, '?q=cafe')).toEqual(['Café da manhã']);
      expect(await descriptions(s, '?q=SALARIO')).toEqual(['Salário']);
      expect(await descriptions(s, `?q=${encodeURIComponent('50%')}`)).toEqual(['Avulso 50% off']);
      expect(await descriptions(s, `?q=${encodeURIComponent('%')}`)).toEqual(['Avulso 50% off']);
      expect(await descriptions(s, '?q=_')).toEqual([]);
      expect(await descriptions(s, `?q=${encodeURIComponent('\\')}`)).toEqual([]);
      await insertTx(s.ws, { cycle_id: s.dec.id, description: 'a_b\\c' });
      expect(await descriptions(s, '?q=a_b')).toEqual(['a_b\\c']);
      expect(await descriptions(s, `?q=${encodeURIComponent('B\\C')}`)).toEqual(['a_b\\c']);
    });

    it('from e to', async () => {
      const s = await setup();
      expect(await descriptions(s, '?from=2026-12-09&to=2026-12-11')).toEqual([
        'Posto',
        'Uber',
        'Café da manhã',
      ]);
    });
  });

  it('excluído nunca aparece, nem nos totais', async () => {
    const s = await setup();

    const body = (await get(s.ana, s.ana.workspaceId, `?account_id=${s.inter.id}`)).json<List>();

    expect(body.items.map((t) => t.id)).not.toContain(s.ids.excluido);
    expect(body.totals).toMatchObject(totals(1, 24000, 0, 14400));
  });

  it('totais do Nubank no ciclo batem com a fatura (BE-061)', async () => {
    const s = await setup();

    const list = (
      await get(s.ana, s.ana.workspaceId, `?account_id=${s.nubank.id}&cycle_id=${s.dec.id}`)
    ).json<List>();
    const statements = (
      await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${s.ana.workspaceId}/cycles/${s.dec.id}/statements`,
        headers: await login(s.ana),
      })
    ).json<{ items: { account_id: string; amount_cents: number; transactions_count: number }[] }>()
      .items;
    const nubank = statements.find((st) => st.account_id === s.nubank.id)!;

    expect(list.totals.expense_cents).toBe(nubank.amount_cents);
    expect(list.totals.count).toBe(nubank.transactions_count);
    expect(nubank.amount_cents).toBe(20000 + 3000 + 28063);
  });

  it('totals.by_account soma o filtro inteiro, não só a página; null = sem conta', async () => {
    const s = await setup();

    const body = (
      await get(s.ana, s.ana.workspaceId, `?cycle_id=${s.dec.id}&type=expense&limit=2`)
    ).json<List>();

    expect(body.items).toHaveLength(2);
    expect(body.next_cursor).not.toBeNull();
    const rest = 20000 + 3000 + 2500 + 28063 + 1200;
    expect(body.totals).toEqual({
      ...totals(6, 24000 + rest, 0, 14400 + rest),
      by_account: [
        { account_id: s.inter.id, ...totals(1, 24000, 0, 14400) },
        { account_id: s.nubank.id, ...totals(3, 51063) },
        { account_id: s.itau.id, ...totals(1, 2500) },
        { account_id: null, ...totals(1, 1200) },
      ],
    });
  });

  describe('despesa e receita separadas (BE-118)', () => {
    const base = async () => {
      const ana = await makeRegisteredUser();
      const ws = { id: ana.workspaceId };
      const dec = await makeCycle(ws, {
        start_date: '2026-12-05',
        end_date: '2027-01-04',
        status: 'open',
      });
      const itau = await makeAccount(ws, { name: 'Itaú', kind: 'checking' });
      const add = (t: Omit<NewTx, 'cycle_id'>) => insertTx(ws, { cycle_id: dec.id, ...t });
      const totalsOf = async (query = '') => (await get(ana, ws.id, query)).json<List>().totals;
      return { ana, ws, dec, itau, add, totalsOf };
    };

    it('conta com salário de 9.000,00 e condomínio de 650,00', async () => {
      const s = await base();
      await s.add({ type: 'income', account_id: s.itau.id, amount_cents: 900000 });
      await s.add({ account_id: s.itau.id, amount_cents: 65000 });

      expect(await s.totalsOf()).toEqual({
        ...totals(2, 65000, 900000),
        by_account: [{ account_id: s.itau.id, ...totals(2, 65000, 900000) }],
      });
    });

    it('estorno reduz a despesa e não vira receita', async () => {
      const s = await base();
      await s.add({ account_id: s.itau.id, amount_cents: 10000 });
      await s.add({ account_id: s.itau.id, amount_cents: -3000 });

      expect(await s.totalsOf()).toEqual({
        ...totals(2, 7000),
        by_account: [{ account_id: s.itau.id, ...totals(2, 7000) }],
      });
    });

    it('com filtro de tipo, o outro lado vem 0', async () => {
      const s = await base();
      await s.add({ type: 'income', account_id: s.itau.id, amount_cents: 900000 });
      await s.add({ account_id: s.itau.id, amount_cents: 65000 });

      expect(await s.totalsOf('?type=expense')).toMatchObject(totals(1, 65000));
      expect(await s.totalsOf('?type=income')).toMatchObject(totals(1, 0, 900000));
    });

    it('pago por outra pessoa entra em account_id null, com a minha parte', async () => {
      const s = await base();
      const bia = await makePerson(s.ws, { name: 'Bia' });
      const res = await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${s.ws.id}/transactions`,
        headers: await login(s.ana),
        payload: {
          type: 'expense',
          description: 'Jantar',
          amount_cents: 10000,
          occurred_on: '2026-12-10',
          paid_by_person_id: bia.id,
          shares: [{ person_id: bia.id, amount_cents: 6000 }],
        },
      });
      expect(res.statusCode, res.body).toBe(201);

      expect(await s.totalsOf()).toEqual({
        ...totals(1, 10000, 0, 4000),
        by_account: [{ account_id: null, ...totals(1, 10000, 0, 4000) }],
      });
    });

    it('a soma de by_account é o total geral em todos os campos', async () => {
      const s = await setup();
      const { by_account, ...total } = (await get(s.ana, s.ana.workspaceId)).json<List>().totals;

      expect(total.income_cents).toBe(900000);
      for (const field of Object.keys(totals(0, 0)) as (keyof Totals)[]) {
        const sum = by_account.reduce((acc, a) => acc + a[field], 0);
        expect(sum, field).toBe(total[field]);
      }
    });
  });

  it('paginação: 250 lançamentos, vários no mesmo dia e mesmo created_at, sem repetir nem pular', async () => {
    const ana = await makeRegisteredUser();
    const ws = { id: ana.workspaceId };
    const dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
    });
    await asOwnerUnguarded(
      `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents,
                                 occurred_on, created_at)
       SELECT $1, $2, 'expense', 'Compra ' || g, 100,
              DATE '2026-12-05' + (g % 3),
              TIMESTAMPTZ '2026-12-10 12:00:00.123456Z' + (g % 2) * INTERVAL '1 microsecond'
         FROM generate_series(1, 250) g`,
      [ws.id, dec.id],
    );

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `?limit=100${cursor ? `&cursor=${cursor}` : ''}`;
      const body: List = (await get(ana, ana.workspaceId, query)).json<List>();
      seen.push(...body.items.map((t) => t.id));
      expect(body.totals.count).toBe(250);
      cursor = body.next_cursor;
      pages++;
    } while (cursor && pages < 10);

    expect(pages).toBe(3);
    expect(seen).toHaveLength(250);
    expect(new Set(seen).size).toBe(250);
  });

  it('cursor malformado ou query inválida: 400', async () => {
    const s = await setup();
    const bad = Buffer.from(JSON.stringify({ o: '2026-12-10', c: 'ontem', i: 'x' })).toString(
      'base64url',
    );

    const res = await get(s.ana, s.ana.workspaceId, `?cursor=${bad}`);
    expect(res.statusCode).toBe(400);
    expect(
      res.json<{ error: { code: string; details: { field: string }[] } }>().error,
    ).toMatchObject({ code: 'VALIDATION_ERROR', details: [{ field: 'cursor' }] });
    for (const q of [
      '?cursor=%%%',
      '?account_id=abc',
      '?type=outro',
      '?installments=sim',
      '?limit=0',
      '?limit=501',
      '?from=2026-02-30',
      '?q=',
      '?foo=1',
    ]) {
      expect((await get(s.ana, s.ana.workspaceId, q)).statusCode, q).toBe(400);
    }
  });

  it('viewer pode ler; outro workspace não vê nada', async () => {
    const s = await setup();
    const viewer = await makeUser();
    await addMember(s.ws, viewer, 'viewer');
    const bia = await makeRegisteredUser();

    expect((await get(viewer, s.ana.workspaceId)).json<List>().items).toHaveLength(8);
    const other = (await get(bia, bia.workspaceId)).json<List>();
    expect(other.items).toEqual([]);
    expect(other.totals).toEqual({ ...totals(0, 0), by_account: [] });
    expect((await get(bia, s.ana.workspaceId)).statusCode).toBe(404);
  });
});
