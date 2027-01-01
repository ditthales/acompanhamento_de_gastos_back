import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asAppUser, asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCategory,
  makeCycle,
  makeInstallmentPlan,
  makePerson,
  makeRecurringTemplate,
  makeRegisteredUser,
  makeTransaction,
} from '../../helpers/factories.js';

type User = { id: string };
type Item = {
  kind: string;
  description: string | null;
  amount_cents: number;
  is_paid: boolean;
  installment_number: number | null;
  is_recurring: boolean;
};
interface Detail {
  total_balance_cents: number;
  cycles: { cycle_id: string; balance_cents: number; [key: string]: unknown }[];
  items?: Item[];
}
interface OwnerCycle {
  cycle_id: string;
  owed_cents: number;
  i_owe_cents: number;
  received_cents: number;
  paid_cents: number;
  carried_in_cents: number;
  carried_out_cents: number;
  balance_cents: number;
  agreed_cents: number | null;
  forecast_in_cents: number;
  deferred_cents: number;
  pending_cents: number;
}

describe('/v1/debts (BE-183)', () => {
  let app: App;
  let ana: User & { workspaceId: string };
  let mae: User & { workspaceId: string };
  let ws: { id: string };
  let person: { id: string };
  let nov: Awaited<ReturnType<typeof makeCycle>>;
  let dec: Awaited<ReturnType<typeof makeCycle>>;

  const link = (id: string, user: User | null) =>
    asOwner('UPDATE people SET linked_user_id = $2 WHERE id = $1', [id, user?.id ?? null]);
  const share = (tx: { id: string }, who: { id: string }, cents: number) =>
    asOwnerUnguarded(
      `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
       VALUES ($1, $2, $3, $4)`,
      [ws.id, tx.id, who.id, cents],
    );

  /** Tudo o que mexe na conta da mãe, com o que ela não pode ver em volta. */
  const fill = async () => {
    const leo = await makePerson(ws, { name: 'LEO SECRETO' });
    const account = await makeAccount(ws, { name: 'CONTA SECRETA', kind: 'credit_card' });
    const category = await makeCategory(ws, { name: 'CATEGORIA SECRETA' });
    const fridge = await makeTransaction(ws, {
      cycle: dec,
      description: 'Geladeira',
      amount_cents: 777_777,
      account_id: account.id,
      category_id: category.id,
    });
    await asOwner(`UPDATE transactions SET notes = 'NOTA SECRETA' WHERE id = $1`, [fridge.id]);
    await share(fridge, person, 30_000);
    await share(fridge, leo, 66_666);
    const other = await makeTransaction(ws, { cycle: dec, description: 'COMPRA SECRETA' });
    await share(other, leo, 500);
    const deleted = await makeTransaction(ws, {
      cycle: dec,
      description: 'Apagada',
      deleted: true,
    });
    await share(deleted, person, 900);

    const paidByHer = await makeTransaction(ws, {
      cycle: dec,
      description: 'Feira',
      amount_cents: 888_888,
    });
    await asOwner(
      'UPDATE transactions SET paid_by_person_id = $2, settled_at = now() WHERE id = $1',
      [paidByHer.id, person.id],
    );
    await share(paidByHer, person, 880_000);
    for (const [description, type, cents, paid] of [
      ['Aluguel', 'income', 20_000, false],
      ['Conserto', 'income', 5_000, true],
      ['Remédio', 'expense', 3_000, false],
    ] as const) {
      const entry = await makeTransaction(ws, {
        cycle: dec,
        description,
        type,
        amount_cents: cents,
      });
      await asOwner(
        `UPDATE transactions SET counterparty_person_id = $2,
                settled_at = CASE WHEN $3 THEN now() END WHERE id = $1`,
        [entry.id, person.id, paid],
      );
    }
    const old = await makeTransaction(ws, { cycle: nov, description: 'Óculos' });
    await share(old, person, 7_000);
    await asOwnerUnguarded(
      `INSERT INTO balance_carryovers (workspace_id, person_id, from_cycle_id, to_cycle_id, amount_cents)
       VALUES ($1, $2, $3, $4, 7000)`,
      [ws.id, person.id, nov.id, dec.id],
    );
    await asOwnerUnguarded(
      `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on, notes)
       VALUES ($1, $2, $3, 12000, '2026-12-20', 'NOTA SECRETA'), ($1, $4, $3, 444, '2026-12-20', NULL)`,
      [ws.id, person.id, dec.id, leo.id],
    );
    await asOwnerUnguarded(
      `INSERT INTO person_cycle_agreements (workspace_id, person_id, cycle_id, amount_cents)
       VALUES ($1, $2, $3, 20000), ($1, $4, $3, 22222)`,
      [ws.id, person.id, dec.id, leo.id],
    );
  };

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    await app.ready();
    ana = await makeRegisteredUser({ email: 'ana@exemplo.com' });
    mae = await makeRegisteredUser({ email: 'mae@exemplo.com' });
    ws = { id: ana.workspaceId };
    nov = await makeCycle(ws, {
      start_date: '2026-11-05',
      end_date: '2026-12-04',
      status: 'closed',
      label: 'nov-dez',
    });
    dec = await makeCycle(ws, {
      start_date: '2026-12-05',
      end_date: '2027-01-04',
      status: 'open',
      label: 'dez-jan',
    });
    person = await makePerson(ws, { name: 'Mãe' });
    await link(person.id, mae);
  });
  afterEach(async () => {
    await app.close();
  });

  const get = async (url: string, user: User = mae) =>
    app.inject({ url, headers: await login(user) });
  const detail = async (query = '', user: User = mae) =>
    get(`/v1/debts/${person.id}${query}`, user);

  it('os saldos são os do extrato do dono, e os itens os explicam', async () => {
    await fill();
    const owner = (
      await get(`/v1/workspaces/${ws.id}/people/${person.id}/balances?include_zero=true`, ana)
    ).json<{ total_balance_cents: number; cycles: OwnerCycle[] }>();
    expect(owner.cycles).toHaveLength(2);

    const list = (await get('/v1/debts')).json<{ items: unknown[] }>();
    expect(list.items).toEqual([
      {
        person_id: person.id,
        owner_name: 'Usuário de teste',
        workspace_name: 'Minhas finanças',
        total_balance_cents: owner.total_balance_cents,
        current_cycle: {
          cycle_id: dec.id,
          label: 'dez-jan',
          balance_cents: owner.cycles[0]!.balance_cents,
          pending_cents: owner.cycles[0]!.pending_cents,
        },
      },
    ]);

    for (const theirs of owner.cycles) {
      const mine = (await detail(`?cycle_id=${theirs.cycle_id}`)).json<Detail>();
      expect(mine.total_balance_cents).toBe(owner.total_balance_cents);
      expect(mine.cycles.find((c) => c.cycle_id === theirs.cycle_id)).toMatchObject({
        owed_cents: theirs.owed_cents,
        owed_to_me_cents: theirs.i_owe_cents,
        paid_cents: theirs.received_cents,
        received_cents: theirs.paid_cents,
        carried_in_cents: theirs.carried_in_cents,
        carried_out_cents: theirs.carried_out_cents,
        balance_cents: theirs.balance_cents,
        agreed_cents: theirs.agreed_cents,
        forecast_in_cents: theirs.forecast_in_cents,
        deferred_cents: theirs.deferred_cents,
        pending_cents: theirs.pending_cents,
      });
      const counted = mine.items!.filter((i) => i.kind === 'payment' || !i.is_paid);
      expect(counted.reduce((sum, i) => sum + i.amount_cents, 0)).toBe(theirs.balance_cents);
    }

    const { items } = (await detail(`?cycle_id=${dec.id}`)).json<Detail>();
    expect(items!.map((i) => [i.kind, i.description, i.amount_cents, i.is_paid])).toEqual([
      ['carried_in', 'nov-dez', 7_000, false],
      ['share', 'Geladeira', 30_000, false],
      ['paid_by_me', 'Feira', -8_888, false],
      ['charge', 'Aluguel', 20_000, false],
      ['charge', 'Conserto', 5_000, true],
      ['credit', 'Remédio', -3_000, false],
      ['payment', null, -12_000, true],
    ]);
  });

  it('diz quais itens vêm de um recorrente (BE-214)', async () => {
    await fill();
    const template = await makeRecurringTemplate(ws, {
      starts_on_month: '2026-12-01',
      type: 'income',
    });
    await asOwner('UPDATE transactions SET recurring_template_id = $1 WHERE description = $2', [
      template.id,
      'Aluguel',
    ]);
    const { items } = (await detail(`?cycle_id=${dec.id}`)).json<Detail>();
    expect(items!.filter((i) => i.is_recurring).map((i) => i.description)).toEqual(['Aluguel']);
    expect(items!.every((i) => typeof i.is_recurring === 'boolean')).toBe(true);
  });

  it('contrato: exatamente estes campos, e nada do que ela não pode ver', async () => {
    await fill();
    const responses = [
      await get('/v1/debts'),
      await detail(),
      await detail(`?cycle_id=${dec.id}`),
      await detail(`?cycle_id=${nov.id}`),
    ];
    for (const res of responses) {
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toMatch(/SECRET/);
      // Valor total, a parte dos outros e do que ela pagou, o combinado e o acerto do Leo.
      // Fora dos ids, que são aleatórios e podem conter qualquer um destes números (BE-219).
      const values = res.body.replaceAll(/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g, 'id');
      expect(values).not.toMatch(/777777|66666|888888|880000|22222|444\b/);
      expect(res.body).not.toContain(ws.id);
    }
    const keys = (value: object) => Object.keys(value).sort();
    const list = responses[0]!.json<{ items: { current_cycle: object }[] }>();
    expect(keys(list)).toEqual(['items']);
    const base = ['owner_name', 'person_id', 'total_balance_cents', 'workspace_name'];
    expect(keys(list.items[0]!)).toEqual(['current_cycle', ...base]);
    expect(keys(list.items[0]!.current_cycle)).toEqual([
      'balance_cents',
      'cycle_id',
      'label',
      'pending_cents',
    ]);
    expect(keys(responses[1]!.json())).toEqual(['cycles', ...base]);
    const body = responses[2]!.json<Detail>();
    expect(keys(body)).toEqual(['cycles', 'items', ...base]);
    for (const cycle of body.cycles) {
      expect(keys(cycle)).toEqual([
        'agreed_cents',
        'balance_cents',
        'carried_in_cents',
        'carried_out_cents',
        'cycle_id',
        'deferred_cents',
        'forecast_in_cents',
        'label',
        'owed_cents',
        'owed_to_me_cents',
        'paid_cents',
        'pending_cents',
        'received_cents',
        'reference_month',
        'status',
      ]);
    }
    for (const item of body.items!) {
      expect(keys(item)).toEqual([
        'amount_cents',
        'description',
        'installment_number',
        'installments_count',
        'is_paid',
        'is_recurring',
        'kind',
        'occurred_on',
      ]);
    }
  });

  describe('valor combinado (BE-198)', () => {
    let jan: { id: string };
    let feb: { id: string };
    const agree = (cycle: { id: string }, cents: number, who = person) =>
      asOwnerUnguarded(
        `INSERT INTO person_cycle_agreements (workspace_id, person_id, cycle_id, amount_cents)
         VALUES ($1, $2, $3, $4)`,
        [ws.id, who.id, cycle.id, cents],
      );
    const pay = (cents: number) =>
      asOwnerUnguarded(
        `INSERT INTO settlements (workspace_id, person_id, cycle_id, amount_cents, settled_on)
         VALUES ($1, $2, $3, $4, '2026-12-20')`,
        [ws.id, person.id, dec.id, cents],
      );
    const FIELDS = [
      'balance_cents',
      'agreed_cents',
      'forecast_in_cents',
      'deferred_cents',
      'pending_cents',
    ] as const;
    /** Os cinco valores de cada ciclo, conferidos com o extrato do dono. */
    const read = async () => {
      const mine = (await detail()).json<{ total_balance_cents: number; cycles: OwnerCycle[] }>();
      const owner = (
        await get(`/v1/workspaces/${ws.id}/people/${person.id}/balances?include_zero=true`, ana)
      ).json<{ total_balance_cents: number; cycles: OwnerCycle[] }>();
      const pick = (cycles: OwnerCycle[]) =>
        Object.fromEntries(cycles.map((c) => [c.cycle_id, FIELDS.map((f) => c[f])]));
      expect(pick(mine.cycles)).toEqual(pick(owner.cycles));
      expect(mine.total_balance_cents).toBe(owner.total_balance_cents);
      const { items } = (await get('/v1/debts')).json<{
        items: { current_cycle: { balance_cents: number; pending_cents: number } }[];
      }>();
      const open = mine.cycles.find((c) => c.cycle_id === dec.id)!;
      expect(items[0]!.current_cycle).toMatchObject({
        balance_cents: open.balance_cents,
        pending_cents: open.pending_cents,
      });
      return { total: mine.total_balance_cents, ...pick(mine.cycles) };
    };

    beforeEach(async () => {
      jan = await makeCycle(ws, {
        start_date: '2027-01-05',
        end_date: '2027-02-04',
        status: 'planned',
        label: 'jan-fev',
      });
      feb = await makeCycle(ws, {
        start_date: '2027-02-05',
        end_date: '2027-03-04',
        status: 'planned',
        label: 'fev-mar',
      });
      const trip = await makeTransaction(ws, { cycle: dec, description: 'Viagem' });
      await share(trip, person, 500_000);
    });

    it('o combinado conta no ciclo, e o resto aparece no próximo, mesmo sem nada dela lá', async () => {
      await agree(dec, 150_000);
      expect(await read()).toEqual({
        total: 500_000,
        [dec.id]: [500_000, 150_000, 0, 350_000, 150_000],
        [jan.id]: [0, null, 350_000, 0, 350_000],
      });
      const planned = await detail(`?cycle_id=${jan.id}`);
      expect(planned.statusCode).toBe(200);
      expect(planned.json<Detail>().items).toEqual([]);
    });

    it('dois seguidos: o resto segue adiante', async () => {
      await agree(dec, 150_000);
      await agree(jan, 150_000);
      expect(await read()).toMatchObject({
        [jan.id]: [0, 150_000, 350_000, 200_000, 150_000],
        [feb.id]: [0, null, 200_000, 0, 200_000],
      });
    });

    it('pago em parte, pago inteiro e combinado maior que o saldo', async () => {
      await agree(dec, 150_000);
      await pay(50_000);
      expect(await read()).toMatchObject({
        total: 450_000,
        [dec.id]: [450_000, 150_000, 0, 350_000, 100_000],
      });
      await pay(100_000);
      expect(await read()).toMatchObject({
        total: 350_000,
        [dec.id]: [350_000, 150_000, 0, 350_000, 0],
      });
      await asOwnerUnguarded(
        'UPDATE person_cycle_agreements SET amount_cents = 900000 WHERE person_id = $1',
        [person.id],
      );
      const after = await read();
      expect(after).toMatchObject({ [dec.id]: [350_000, 900_000, 0, 0, 350_000] });
      expect(after).not.toHaveProperty(jan.id);
    });

    it('quando o dono é quem deve, o combinado não muda nada; ciclo fechado não adia', async () => {
      await agree(dec, 150_000);
      await pay(530_000);
      expect(await read()).toMatchObject({ [dec.id]: [-30_000, 150_000, 0, 0, -30_000] });

      const old = await makeTransaction(ws, { cycle: nov, description: 'Óculos' });
      await share(old, person, 7_000);
      await agree(nov, 2_000);
      expect(await read()).toMatchObject({ [nov.id]: [7_000, 2_000, 0, 0, 2_000] });
    });

    it('duas pessoas no mesmo espaço: cada uma só vê o seu', async () => {
      const bia = await makeRegisteredUser();
      const hers = await makePerson(ws, { name: 'Bia' });
      await link(hers.id, bia);
      const dinner = await makeTransaction(ws, { cycle: dec, description: 'Jantar' });
      await share(dinner, hers, 40_000);
      await agree(dec, 150_000);
      await agree(dec, 33_333, hers);
      expect((await detail()).body).not.toContain('33333');
      const res = await get(`/v1/debts/${hers.id}`, bia);
      expect(res.json<Detail>().cycles.find((c) => c.cycle_id === dec.id)).toMatchObject({
        agreed_cents: 33_333,
        deferred_cents: 6_667,
      });
      expect(res.body).not.toContain('150000');
      expect((await get(`/v1/debts/${person.id}`, bia)).statusCode).toBe(404);
    });
  });

  it('em todas as rotas de {ws}: 404 WORKSPACE_NOT_FOUND', async () => {
    const headers = await login(mae);
    expect(app.workspaceRoutes.length).toBeGreaterThan(50);
    for (const { method, url } of app.workspaceRoutes) {
      if (method === 'HEAD') continue;
      const res = await app.inject({
        method: method as 'GET',
        url: url.replace(':workspaceId', ws.id).replace(/:\w+/g, randomUUID()),
        headers,
        ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
      });
      // Corpo ou busca inválidos param antes, na validação, sem tocar no banco.
      if (res.statusCode === 400) {
        expect(res.json(), url).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
      } else {
        expect(res.statusCode, `${method} ${url}`).toBe(404);
        expect(res.json(), url).toMatchObject({ error: { code: 'WORKSPACE_NOT_FOUND' } });
      }
    }
  });

  it('no banco, nenhuma tabela do espaço aparece para ela', async () => {
    await fill();
    for (const table of ['people', 'transactions', 'transaction_shares', 'settlements', 'cycles']) {
      const seen = await asAppUser(mae.id, (c) =>
        c.query(`SELECT 1 FROM ${table} WHERE workspace_id = $1`, [ws.id]),
      );
      expect(seen.rowCount, table).toBe(0);
    }
  });

  it('ligada em dois espaços: vê os dois, cada um com o seu', async () => {
    await fill();
    const bia = await makeRegisteredUser();
    await asOwner(`UPDATE people SET name = 'Bia' WHERE workspace_id = $1`, [bia.workspaceId]);
    const there = await makePerson({ id: bia.workspaceId }, { name: 'Sogra' });
    await link(there.id, mae);
    const { items } = (await get('/v1/debts')).json<{ items: Record<string, unknown>[] }>();
    expect(items.map((d) => [d.owner_name, d.total_balance_cents, d.current_cycle])).toEqual([
      ['Bia', 0, null],
      ['Usuário de teste', 33_112, expect.objectContaining({ balance_cents: 33_112 })],
    ]);
    const empty = await get(`/v1/debts/${there.id}`);
    expect(empty.json<Detail>().cycles).toEqual([]);
    // O ciclo de um espaço não abre pelo cadastro do outro.
    expect((await get(`/v1/debts/${there.id}?cycle_id=${dec.id}`)).statusCode).toBe(404);
  });

  it('desligar no meio: some na hora', async () => {
    await fill();
    expect((await detail()).statusCode).toBe(200);
    await link(person.id, null);
    expect((await get('/v1/debts')).json()).toEqual({ items: [] });
    const res = await detail();
    expect([res.statusCode, res.json<{ error: { code: string } }>().error.code]).toEqual([
      404,
      'NOT_FOUND',
    ]);
  });

  it('espaço arquivado some, e volta ao ser restaurado', async () => {
    await asOwner('UPDATE workspaces SET archived_at = now() WHERE id = $1', [ws.id]);
    expect((await get('/v1/debts')).json()).toEqual({ items: [] });
    expect((await detail()).statusCode).toBe(404);
    await asOwner('UPDATE workspaces SET archived_at = NULL WHERE id = $1', [ws.id]);
    expect((await detail()).statusCode).toBe(200);
  });

  it('o cadastro de outra pessoa dá 404, até para o dono', async () => {
    expect((await detail('', ana)).statusCode).toBe(404);
    expect((await get(`/v1/debts/${randomUUID()}`)).statusCode).toBe(404);
  });

  it('membro e ligada: vê o espaço e o que deve', async () => {
    await fill();
    await addMember(ws, mae, 'viewer');
    expect((await get('/v1/debts')).json<{ items: unknown[] }>().items).toHaveLength(1);
    const res = await get(`/v1/workspaces/${ws.id}`);
    expect(res.json<{ self_person_name: string }>().self_person_name).toBe('Usuário de teste');
  });

  it('parcela aparece com o número e o total', async () => {
    const card = await makeAccount(ws, { name: 'Cartão', kind: 'credit_card' });
    const plan = await makeInstallmentPlan(ws, {
      account_id: card.id,
      first_reference_month: '2026-10-01',
      installments_count: 12,
    });
    const sofa = await makeTransaction(ws, { cycle: dec, description: 'Sofá' });
    await asOwnerUnguarded(
      'UPDATE transactions SET installment_plan_id = $2, installment_number = 3 WHERE id = $1',
      [sofa.id, plan.id],
    );
    await share(sofa, person, 400);
    expect((await detail(`?cycle_id=${dec.id}`)).json<Detail>().items).toMatchObject([
      { installment_number: 3, installments_count: 12, amount_cents: 400 },
    ]);
  });
});
