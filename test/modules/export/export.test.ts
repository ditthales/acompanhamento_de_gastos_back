import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../src/app.js';
import { BATCH_ROWS } from '../../../src/db/cursor.js';
import { getPool } from '../../../src/db/pool.js';
import { withUserTx } from '../../../src/db/tx.js';
import { EXPORTED_TABLES } from '../../../src/modules/export/repository.js';
import { exportWorkspace } from '../../../src/modules/export/service.js';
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
import { fillWorkspace } from '../../helpers/fill-workspace.js';

type Rows = Record<string, unknown>[];
type Export = { schema_version: number; exported_at: string; workspace: Rows[number] } & Record<
  (typeof EXPORTED_TABLES)[number],
  Rows
>;

describe('GET {ws}/export (BE-149)', () => {
  let app: App;
  let ana: Awaited<ReturnType<typeof makeRegisteredUser>>;
  let ws: { id: string };

  beforeEach(async () => {
    await resetDb();
    app = await buildTestApp();
    ana = await makeRegisteredUser({ email: 'ana@exemplo.com' });
    ws = { id: ana.workspaceId };
  });
  afterEach(async () => {
    await app.close();
  });

  const url = (format?: string) =>
    `/v1/workspaces/${ws.id}/export${format ? `?format=${format}` : ''}`;
  const get = async (format?: string, user: { id: string } = ana) =>
    app.inject({ method: 'GET', url: url(format), headers: await login(user) });

  /** Linhas do CSV, sem o BOM e o cabeçalho. Serve para células sem `;` nem aspas. */
  const cells = (csv: string) =>
    csv
      .split('\r\n')
      .slice(1, -1)
      .map((line) => line.split(';'));
  const toCents = (money: string) => Number(money.replace(',', ''));

  /** Acessos de agentes são credenciais, não dados do espaço (BE-162). Os lembretes são controle interno (BE-202). */
  const NOT_EXPORTED = [
    'agent_grants',
    'due_reminders_sent',
    'oauth_codes',
    'workspace_invitations',
  ];

  it('a lista de tabelas tem todas as que têm workspace_id no banco', async () => {
    const { rows } = await asOwner<{ name: string }>(
      `SELECT c.table_name AS name FROM information_schema.columns c
         JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = 'public' AND c.column_name = 'workspace_id'
          AND t.table_type = 'BASE TABLE'`,
    );
    expect(
      [...EXPORTED_TABLES].sort(),
      'tabela nova: ponha em EXPORTED_TABLES, ou aqui se ela não deve ser exportada',
    ).toEqual(
      rows
        .map((r) => r.name)
        .filter((name) => !NOT_EXPORTED.includes(name))
        .sort(),
    );
  });

  it('JSON: dados de todas as tabelas, com arquivados e excluídos', async () => {
    const { market, deleted } = await fillWorkspace(ws);
    await makePerson(ws, { name: 'Arquivada', archived: true });

    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename="gastos-minhas-financas-\d{4}-\d\d-\d\d\.json"$/,
    );

    const body = res.json<Export>();
    expect(body.schema_version).toBe(3);
    expect(Math.abs(Date.parse(body.exported_at) - Date.now())).toBeLessThan(60_000);
    expect(body.workspace).toMatchObject({ id: ws.id, name: 'Minhas finanças' });
    expect(EXPORTED_TABLES.filter((t) => body[t].length === 0)).toEqual([]);

    // As mesmas linhas que o banco tem.
    for (const table of EXPORTED_TABLES) {
      const { rows } = await asOwner<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE workspace_id = $1`,
        [ws.id],
      );
      expect([table, body[table].length]).toEqual([table, rows[0]!.n]);
    }
    expect(body.people.map((p) => p.name)).toContain('Arquivada');
    expect(body.transactions.find((t) => t.id === deleted.id)?.deleted_at).not.toBeNull();
    expect(body.transactions.find((t) => t.id === market.id)).toMatchObject({
      description: 'Feira',
      amount_cents: 10_001,
      occurred_on: '2027-01-01',
    });
  });

  it('não leva outro espaço, nem e-mail de ninguém', async () => {
    const bia = await makeRegisteredUser({ email: 'bia@exemplo.com' });
    // A Ana é dona dos dois: o RLS sozinho deixaria passar.
    await addMember({ id: bia.workspaceId }, ana, 'owner');
    await makePerson({ id: bia.workspaceId }, { name: 'Segredo da Bia' });
    const cycle = await makeCycle(
      { id: bia.workspaceId },
      { start_date: '2027-01-01', end_date: '2027-01-31' },
    );
    await makeTransaction({ id: bia.workspaceId }, { cycle, description: 'Segredo da Bia' });

    const json = await get('json');
    expect(json.body).not.toContain('Segredo');
    expect(json.body).not.toContain(bia.workspaceId);
    expect(json.body).not.toMatch(/@exemplo\.com|argon2/);
    expect((await get('csv')).body).not.toContain('Segredo');
  });

  it('CSV: cabeçalho, nomes no lugar de ids, datas e valores em português', async () => {
    await fillWorkspace(ws);
    const res = await get('csv');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(/\.csv"$/);
    expect([...res.rawPayload.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(res.body.replace('\uFEFF', '').split('\r\n')).toEqual([
      'Ciclo;Data;Tipo;Descrição;Categoria;Conta;Parcela;Valor;Minha parte;Parte dos outros;' +
        'Pago por;Pessoa;Vencimento;Pago em;Observações',
      '2027-01;01/01/2027;Despesa;Feira;Alimentação;Conta;3 de 10;100,01;60,01;Bia: 40,00;;;;;',
      '2027-02;01/02/2027;Receita;Compra;;;;5000,00;5000,00;;;;;;',
      '',
    ]);
  });

  it('CSV: `;`, aspas, quebra de linha e fórmula', async () => {
    const cycle = await makeCycle(ws, { start_date: '2027-01-01', end_date: '2027-01-31' });
    await makeTransaction(ws, {
      cycle,
      description: '=HYPERLINK("http://x";"ç")',
      amount_cents: -5,
    });
    const { body } = await get('csv');
    expect(body).toContain(`;"'=HYPERLINK(""http://x"";""ç"")";;;;-0,05;-0,05;`);
  });

  it('as somas do CSV batem com o resumo de cada ciclo', async () => {
    const jan = await makeCycle(ws, { start_date: '2027-01-01', end_date: '2027-01-31' });
    const feb = await makeCycle(ws, { start_date: '2027-02-01', end_date: '2027-02-28' });
    const checking = await makeAccount(ws, { kind: 'checking' });
    const amounts = [1999, -350, 123_456, 1, 70_007];
    for (const cycle of [jan, feb]) {
      for (const [i, amount_cents] of amounts.entries()) {
        const type = i % 2 ? 'income' : 'expense';
        await makeTransaction(ws, { cycle, type, amount_cents, account_id: checking.id });
      }
      await makeTransaction(ws, { cycle, amount_cents: 999, deleted: true });
    }
    const rows = cells((await get('csv')).body);
    const sum = (cycle: string, type: string) =>
      rows
        .filter((r) => r[0] === cycle && r[2] === type)
        .reduce((total, r) => total + toCents(r[7]!), 0);

    for (const [id, label] of [
      [jan.id, '2027-01'],
      [feb.id, '2027-02'],
    ] as const) {
      const summary = await app.inject({
        method: 'GET',
        url: `/v1/workspaces/${ws.id}/cycles/${id}/summary`,
        headers: await login(ana),
      });
      expect(summary.json()).toMatchObject({
        total_expense_cents: sum(label, 'Despesa'),
        total_income_cents: sum(label, 'Receita'),
      });
    }
  });

  it('10 mil lançamentos: tudo no arquivo, um lote de cada vez na memória', async () => {
    const cycle = await makeCycle(ws, { start_date: '2027-01-01', end_date: '2027-01-31' });
    await asOwnerUnguarded(
      `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents, occurred_on)
       SELECT $1, $2, 'expense', 'Compra ' || n, n, '2027-01-05' FROM generate_series(1, 10000) n`,
      [ws.id, cycle.id],
    );
    expect(cells((await get('csv')).body)).toHaveLength(10_000);
    expect((await get('json')).json<Export>().transactions).toHaveLength(10_000);

    const lines = await withUserTx(
      ana.id,
      async (tx) => {
        const { chunks } = await exportWorkspace(tx, ws.id, 'csv');
        const sizes: number[] = [];
        for await (const chunk of chunks) sizes.push(chunk.split('\r\n').length - 1);
        return sizes;
      },
      { snapshot: true },
    );
    expect(Math.max(...lines)).toBe(BATCH_ROWS);
  });

  it('o arquivo é de um instante só: o que muda no meio não entra', async () => {
    const people = await withUserTx(
      ana.id,
      async (tx) => {
        const { chunks } = await exportWorkspace(tx, ws.id, 'json');
        let text = '';
        for await (const chunk of chunks) {
          if (!text) await makePerson(ws, { name: 'Chegou depois' });
          text += chunk;
        }
        return (JSON.parse(text) as Export).people;
      },
      { snapshot: true },
    );
    expect(people).toHaveLength(1);
  });

  it('só o owner: editor e viewer recebem 403, e quem é de fora, 404', async () => {
    for (const role of ['editor', 'viewer'] as const) {
      const user = await makeUser();
      await addMember(ws, user, role);
      expect((await get('json', user)).statusCode).toBe(403);
    }
    expect((await get('json', await makeUser())).statusCode).toBe(404);
  });

  it('formato desconhecido: 400', async () => {
    expect((await get('xlsx')).statusCode).toBe(400);
  });

  it('5 por hora por usuário', async () => {
    for (let i = 0; i < 5; i++) expect((await get('csv')).statusCode).toBe(200);
    expect((await get('csv')).statusCode).toBe(429);
    const other = await makeUser();
    await addMember(ws, other, 'owner');
    expect((await get('csv', other)).statusCode).toBe(200);
  });

  it('quem desiste no meio do download não prende a conexão do banco', async () => {
    const cycle = await makeCycle(ws, { start_date: '2027-01-01', end_date: '2027-01-31' });
    await asOwnerUnguarded(
      `INSERT INTO transactions (workspace_id, cycle_id, type, description, amount_cents, occurred_on, notes)
       SELECT $1, $2, 'expense', 'Compra', n, '2027-01-05', repeat('x', 2000)
         FROM generate_series(1, 10000) n`,
      [ws.id, cycle.id],
    );
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const busy = () => getPool().totalCount - getPool().idleCount;
    // Mais do que as 2 vagas: se uma ficasse presa, a última não terminaria.
    for (let i = 0; i < 3; i++) {
      const headers = await login(ana);
      await new Promise<void>((resolve, reject) => {
        // `node:http`, porque depois de um abort o fetch deixa outra conexão aberta, e o close a espera.
        const req = http.get(address + url('json'), { headers, agent: false }, (res) => {
          res.once('data', () => {
            expect([res.statusCode, busy()]).toEqual([200, 1]);
            req.destroy();
            resolve();
          });
        });
        req.once('error', reject);
      });
      await vi.waitFor(() => expect(busy()).toBe(0));
    }
    expect((await get('csv')).statusCode).toBe(200);
  });

  it('erro no meio corta o download, em vez de entregar um arquivo incompleto', async () => {
    await asOwner('REVOKE SELECT ON goal_movements FROM app_user');
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const res = await fetch(address + url('json'), { headers: await login(ana) });
      expect(res.status).toBe(200);
      await expect(res.text()).rejects.toThrow();
    } finally {
      await asOwner('GRANT SELECT ON goal_movements TO app_user');
    }
  });
});
