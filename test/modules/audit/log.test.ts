import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.js';
import type { AuditEventBody, AuditLogBody } from '../../../src/modules/audit/schemas.js';
import { buildTestApp, login } from '../../helpers/app.js';
import { asOwner, asOwnerUnguarded, resetDb } from '../../helpers/db.js';
import {
  addMember,
  makeAccount,
  makeCycle,
  makePerson,
  makeRegisteredUser,
  makeTransaction,
  makeUser,
} from '../../helpers/factories.js';

describe('GET {ws}/audit-log (BE-170)', () => {
  let app: App;
  let ana: Awaited<ReturnType<typeof makeRegisteredUser>>;
  let ws: { id: string };

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    ana = await makeRegisteredUser();
    ws = { id: ana.workspaceId };
  });
  afterEach(async () => {
    await app.close();
  });

  const call = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    { body, user = ana, id }: { body?: object; user?: { id: string }; id?: string } = {},
  ) => {
    const res = await app.inject({
      method,
      url: `/v1/workspaces/${ws.id}${path}`,
      headers: { ...(await login(user)), ...(id && { 'x-request-id': id }) },
      ...(body && { payload: body }),
    });
    return res;
  };
  const history = async (query = '') => {
    const res = await call('GET', `/audit-log${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<AuditLogBody>();
  };
  const forget = () => asOwner('DELETE FROM audit_log');
  /** `tabela AÇÃO` de cada alteração, em ordem alfabética. */
  const summary = (event: AuditEventBody) =>
    event.changes.map((c) => `${c.table} ${c.action}`).sort();

  const dec = () =>
    makeCycle(ws, { start_date: '2026-12-01', end_date: '2026-12-31', status: 'open' });

  it('editar um lançamento mostra o valor antigo e o novo, com o autor', async () => {
    const market = await makeTransaction(ws, {
      cycle: await dec(),
      description: 'Mercado',
      amount_cents: 4890,
    });
    await forget();
    const edit = await call('PATCH', `/transactions/${market.id}`, {
      body: { amount_cents: 8490 },
      id: 'editar-1',
    });
    expect(edit.statusCode, edit.body).toBe(200);

    expect(await history()).toEqual({
      items: [
        {
          at: expect.any(String) as unknown,
          source: 'app',
          user: { id: ana.id, name: 'Usuário de teste' },
          agent: null,
          request_id: 'editar-1',
          changes: [
            {
              id: expect.any(Number) as unknown,
              table: 'transactions',
              row_id: market.id,
              action: 'UPDATE',
              item: expect.objectContaining({ description: 'Mercado', type: 'expense' }) as unknown,
              before: { amount_cents: 4890 },
              after: { amount_cents: 8490 },
            },
          ],
        },
      ],
      next_cursor: null,
    });

    // A mesma edição de novo não muda nada, então não entra.
    await call('PATCH', `/transactions/${market.id}`, { body: { amount_cents: 8490 } });
    expect((await history()).items).toHaveLength(1);
  });

  it('fechar um ciclo com transferências é um evento só', async () => {
    const cycle = await dec();
    await makeCycle(ws, { start_date: '2027-01-01', end_date: '2027-01-31' });
    for (const name of ['Bia', 'Leo', 'Rui']) {
      const person = await makePerson(ws, { name });
      const tx = await makeTransaction(ws, { cycle, amount_cents: 1000 });
      await asOwnerUnguarded(
        `INSERT INTO transaction_shares (workspace_id, transaction_id, person_id, amount_cents)
         VALUES ($1, $2, $3, 1000)`,
        [ws.id, tx.id, person.id],
      );
    }
    await forget();
    const close = await call('POST', `/cycles/${cycle.id}/close`);
    expect(close.statusCode, close.body).toBe(200);

    const { items } = await history();
    expect(items).toHaveLength(1);
    expect(items[0]!.request_id).toBe(close.headers['x-request-id']);
    expect(summary(items[0]!)).toEqual([
      ...Array<string>(3).fill('balance_carryovers INSERT'),
      'cycles UPDATE',
    ]);
    expect(items[0]!.changes.find((c) => c.table === 'cycles')).toMatchObject({
      item: { label: '2026-12' },
      before: { status: 'open', closed_at: null },
      after: { status: 'closed' },
    });
  });

  it('a mesma requisição repetida com o mesmo id são dois eventos', async () => {
    const cycle = await dec();
    await forget();
    for (const label of ['Um', 'Dois']) {
      await call('PATCH', `/cycles/${cycle.id}`, { body: { label }, id: 'igual' });
    }
    expect((await history()).items.map((e) => e.changes[0]!.after)).toEqual([
      { label: 'Dois' },
      { label: 'Um' },
    ]);
  });

  it('abrir um ciclo com 100 parcelas é um evento com todas', async () => {
    const card = await makeAccount(ws, { kind: 'credit_card' });
    await asOwner(
      `INSERT INTO installment_plans (workspace_id, account_id, description, installment_amount_cents,
                                      installments_count, first_reference_month)
       SELECT $1, $2, 'Compra ' || n, 1000, 10, '2026-12-01' FROM generate_series(1, 100) n`,
      [ws.id, card.id],
    );
    await forget();
    const res = await call('POST', '/cycles', {
      body: {
        label: 'dez-26',
        reference_month: '2026-12-01',
        start_date: '2026-12-01',
        end_date: '2026-12-31',
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const { items } = await history();
    expect(items).toHaveLength(1);
    expect(items[0]!.changes.filter((c) => c.table === 'transactions')).toHaveLength(100);
  });

  describe('filtros e páginas', () => {
    let tx: { id: string };
    let bia: { id: string };
    let editor: { id: string };
    let cycle: { id: string };

    /** Do mais antigo ao mais novo: 3 edições da Ana, 1 da outra pessoa e 1 do sistema. */
    beforeEach(async () => {
      const created = await dec();
      cycle = created;
      tx = await makeTransaction(ws, { cycle: created, amount_cents: 1000 });
      bia = await makePerson(ws, { name: 'Bia' });
      editor = await makeUser({ display_name: 'Editora' });
      await addMember(ws, editor, 'editor');
      await forget();
      await call('PATCH', `/transactions/${tx.id}`, {
        body: { shares: [{ person_id: bia.id, amount_cents: 400 }] },
      });
      await call('PATCH', `/cycles/${cycle.id}`, { body: { notes: 'A' } });
      await call('PATCH', `/cycles/${cycle.id}`, { body: { notes: 'B' } });
      await call('PATCH', `/cycles/${cycle.id}`, { body: { notes: 'C' }, user: editor });
      await asOwner(`UPDATE cycles SET notes = 'D'`);
    });

    const tables = (log: AuditLogBody) => log.items.map((e) => e.changes.map((c) => c.table));

    it('table, row_id, source e user_id', async () => {
      expect((await history()).items).toHaveLength(5);
      expect(tables(await history('?table=transaction_shares'))).toEqual([['transaction_shares']]);
      expect((await history('?table=transaction_shares&table=cycles')).items).toHaveLength(5);
      // O histórico do lançamento traz as partes dele.
      const [split] = (await history(`?row_id=${tx.id}`)).items;
      expect(split!.changes).toContainEqual(
        expect.objectContaining({
          table: 'transaction_shares',
          item: { person_id: bia.id, description: 'Compra' },
          after: expect.objectContaining({ amount_cents: 400 }) as unknown,
        }),
      );
      expect((await history('?source=system')).items).toMatchObject([
        { user: null, request_id: null, source: 'system' },
      ]);
      expect((await history('?source=agent')).items).toEqual([]);
      expect((await history(`?user_id=${editor.id}`)).items).toMatchObject([
        { user: { id: editor.id, name: 'Editora' } },
      ]);
    });

    it('from e to são dias no fuso de quem pede, inclusive', async () => {
      // 02:30 UTC do dia 11 ainda é dia 10 em São Paulo.
      await asOwner(`UPDATE audit_log SET at = '2026-12-11T02:30:00Z' WHERE source = 'system'`);
      const found = async (query: string) =>
        (await history(`?source=system&${query}`)).items.length;
      expect(await found('from=2026-12-10&to=2026-12-10')).toBe(1);
      expect(await found('from=2026-12-11')).toBe(0);
      expect(await found('to=2026-12-09')).toBe(0);
    });

    it('as páginas juntas dão a lista inteira, sem cortar um evento', async () => {
      const all = (await history()).items;
      const seen: AuditEventBody[] = [];
      let cursor: string | null = null;
      do {
        const page: AuditLogBody = await history(
          `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        );
        expect(page.items.length).toBeLessThanOrEqual(2);
        seen.push(...page.items);
        cursor = page.next_cursor;
      } while (cursor);
      expect(seen).toEqual(all);
    });

    it('parâmetro inválido dá 400', async () => {
      for (const query of [
        'cursor=x',
        `cursor=${Buffer.from('{"at":"ontem","request":""}').toString('base64url')}`,
        'table=users',
        'row_id=1',
        'source=x',
        'limit=0',
        'limit=101',
        'from=2026-02-30',
      ]) {
        expect((await call('GET', `/audit-log?${query}`)).statusCode, query).toBe(400);
      }
    });
  });

  it('só o owner do espaço vê', async () => {
    const editor = await makeUser();
    await addMember(ws, editor, 'editor');
    expect((await call('GET', '/audit-log', { user: editor })).statusCode).toBe(403);
    expect((await call('GET', '/audit-log', { user: await makeUser() })).statusCode).toBe(404);
  });

  it('não mostra o que é de outro espaço da mesma pessoa', async () => {
    const other = await makeRegisteredUser();
    await addMember({ id: other.workspaceId }, ana, 'owner');
    await makeCycle(
      { id: other.workspaceId },
      { start_date: '2026-12-01', end_date: '2026-12-31' },
    );
    expect((await history()).items).toEqual([]);
  });

  it('o que uma conta apagada fez continua, sem o nome', async () => {
    await dec();
    await asOwner(`UPDATE audit_log SET user_id = gen_random_uuid(), source = 'app'`);
    expect((await history()).items).toMatchObject([{ user: { name: null } }]);
  });
});
